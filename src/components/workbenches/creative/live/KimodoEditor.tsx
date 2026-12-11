// 47 · 本机 Kimodo 分段编辑器：04 详情「重新合成」与「直接文生动作」共用（design/prd/47-creative-kimodo-motion.md §2、§6）。
// 校验与服务端一致：每人 1–6 段，中英文去空白后非空，单段 0.5–6 秒，总计 ≤12 秒；过渡帧上限按段帧数推出。
import type { KimodoStatus, Segment, Skeleton } from '../../../../../packages/contracts/src/vault';
import { SKELETON_ZH } from './VaultDecompose';

export type KimodoDraft = { segments: Segment[]; skeleton: Skeleton; seed: string; transition: string };
export const SAMPLE_SEGMENTS: Segment[] = [
  { labelZh: '前行两步', promptEn: 'Take two steps forward.', durationSec: 2 },
  { labelZh: '停步回头', promptEn: 'Stop and look back over the left shoulder.', durationSec: 3 },
];
const FPS = 30;

/** 段帧数：累计秒数 × 30 四舍五入再作相邻差（总帧数 = round(总秒数 × 30)）。 */
export function segmentFrames(segs: Segment[]): number[] {
  let acc = 0, prev = 0;
  return segs.map(s => { acc += s.durationSec; const at = Math.round(acc * FPS); const n = at - prev; prev = at; return n; });
}
/** 多段过渡上限 min(60, 首段帧数, 各后续段帧数 − 1)；单段为 1。 */
export function transitionMax(segs: Segment[]): number {
  if (segs.length < 2) return 1;
  const f = segmentFrames(segs);
  return Math.max(1, Math.min(60, f[0], ...f.slice(1).map(x => x - 1)));
}
/** 返回第一条问题（中文），全部合规返回空串。 */
export function checkDraft(d: KimodoDraft): string {
  const n = d.segments.length;
  if (n < 1 || n > 6) return '分段要有 1–6 段。';
  for (let i = 0; i < n; i++) {
    const s = d.segments[i];
    if (!s.labelZh.trim()) return `第 ${i + 1} 段缺中文短标。`;
    if (!s.promptEn.trim()) return `第 ${i + 1} 段缺英文提示词。`;
    if (!(s.durationSec >= .5 && s.durationSec <= 6)) return `第 ${i + 1} 段时长要在 0.5–6 秒。`;
  }
  const total = d.segments.reduce((a, s) => a + s.durationSec, 0);
  if (total > 12 + 1e-9) return `总时长 ${total.toFixed(1)} 秒，超过 12 秒。`;
  if (d.seed.trim() !== '') { const v = Number(d.seed); if (!Number.isSafeInteger(v) || v < 0) return 'seed 要是非负整数。'; }
  if (n > 1 && d.transition.trim() !== '') {
    const v = Number(d.transition), hi = transitionMax(d.segments);
    if (!Number.isInteger(v) || v < 1 || v > hi) return `过渡帧要是 1–${hi} 的整数。`;
  }
  return '';
}
/** 草稿 → 请求体里的四个可选字段；seed / 过渡帧留空表示交给服务端（新建生成、重算沿用）。 */
export function draftBody(d: KimodoDraft) {
  return {
    segments: d.segments.map(s => ({ labelZh: s.labelZh.trim(), promptEn: s.promptEn.trim(), durationSec: s.durationSec })),
    skeleton: d.skeleton,
    ...(d.seed.trim() !== '' ? { seed: Number(d.seed) } : {}),
    ...(d.segments.length > 1 && d.transition.trim() !== '' ? { transitionFrames: Number(d.transition) } : {}),
  };
}

export default function KimodoEditor({ draft, status, statusErr, active = -1, disabled, onChange }: {
  draft: KimodoDraft; status: KimodoStatus | null; statusErr?: string; active?: number; disabled?: boolean; onChange: (d: KimodoDraft) => void;
}) {
  const segs = draft.segments;
  const set = (i: number, patch: Partial<Segment>) => onChange({ ...draft, segments: segs.map((s, k) => k === i ? { ...s, ...patch } : s) });
  const move = (i: number, d: -1 | 1) => { const s = [...segs]; [s[i], s[i + d]] = [s[i + d], s[i]]; onChange({ ...draft, segments: s }); };
  const total = segs.reduce((a, s) => a + s.durationSec, 0);
  const frames = Math.round(total * FPS), hi = transitionMax(segs);
  const avail = new Set(status?.availableSkeletons ?? []);
  return <section className="vt-sec vt-kimodo">
    <span className="rh-micro">Kimodo 分段 · {segs.length} 段 · {total.toFixed(1)}s · {frames} 帧</span>
    <div className="vt-kimodo-skel cr-seg" role="radiogroup" aria-label="骨架">
      {(['soma', 'g1'] as const).map(k => {
        const why = status ? (avail.has(k) ? '' : status.reasons[k] || '本机没有这套骨架') : '';
        return <button key={k} role="radio" aria-checked={draft.skeleton === k} aria-pressed={draft.skeleton === k} disabled={disabled || (!!status && !avail.has(k))} title={why}
          onClick={() => onChange({ ...draft, skeleton: k })}>{SKELETON_ZH[k]}</button>;
      })}
    </div>
    {status && (['soma', 'g1'] as const).filter(k => !avail.has(k)).map(k => <small key={k} className="vt-note">{SKELETON_ZH[k]} 不可用：{status.reasons[k] || '本机没有这套骨架'}</small>)}
    {statusErr && <small className="vt-note">本机 Kimodo 状态没取到：{statusErr}</small>}
    <div className="vt-steps">
      {segs.map((s, i) => <div key={i} className="vt-step" data-active={i === active || undefined}>
        <div className="vt-seg-head"><b>{String(i + 1).padStart(2, '0')}</b>
          <input aria-label="中文短标" value={s.labelZh} maxLength={40} disabled={disabled} placeholder="中文短标，如「停步回头」" onChange={e => set(i, { labelZh: e.target.value })} />
          <label className="vt-seg-dur">s<input type="number" min="0.5" max="6" step="0.1" value={s.durationSec} disabled={disabled} onChange={e => { const n = Number(e.target.value); if (Number.isFinite(n)) set(i, { durationSec: Math.round(n * 10) / 10 }); }} /></label>
          <button className="rh-btn" disabled={disabled || i === 0} onClick={() => move(i, -1)} aria-label="上移">↑</button>
          <button className="rh-btn" disabled={disabled || i === segs.length - 1} onClick={() => move(i, 1)} aria-label="下移">↓</button>
          <button className="rh-btn" disabled={disabled || segs.length <= 1} onClick={() => onChange({ ...draft, segments: segs.filter((_, k) => k !== i) })} aria-label="删除这段">×</button></div>
        <textarea className="vt-mono" rows={2} aria-label="英文提示词" value={s.promptEn} maxLength={500} disabled={disabled} placeholder="English prompt: visible limbs, direction, timing." onChange={e => set(i, { promptEn: e.target.value })} />
      </div>)}
    </div>
    <div className="vt-kimodo-nums">
      <button className="rh-btn" disabled={disabled || segs.length >= 6 || total + 0.5 > 12 + 1e-9} onClick={() => onChange({ ...draft, segments: [...segs, { labelZh: '', promptEn: '', durationSec: Math.min(2, Math.max(.5, Math.round((12 - total) * 10) / 10)) }] })}>＋ 加一段</button>
      <label>seed<input type="number" min="0" step="1" value={draft.seed} disabled={disabled} placeholder="自动" onChange={e => onChange({ ...draft, seed: e.target.value })} /></label>
      <label>过渡帧<input type="number" min="1" max={hi} step="1" value={segs.length > 1 ? draft.transition : '1'} disabled={disabled || segs.length < 2} placeholder={`默认 ${Math.min(15, hi)}`} onChange={e => onChange({ ...draft, transition: e.target.value })} /></label>
    </div>
    <small className="vt-note">每段 0.5–6 秒，合计 ≤ 12 秒；{segs.length > 1 ? `过渡帧 1–${hi}，留空取 ${Math.min(15, hi)}` : '单段过渡固定为 1'}。</small>
  </section>;
}
