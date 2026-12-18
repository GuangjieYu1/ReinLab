import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { BoardFocus, RefEvent, Outline, Proposal, TextEdit, Work, WorldSnapshot, CreativeViewing, NextStepAction, WorldSaveReceipt, PaidApproval, AutonomyState } from '../../../../../packages/contracts/src/creative';
import type { KernelCommand } from '../../../../../packages/contracts/src/asset';
import AgentDock, { type DockEvent, type AssetPick, type AssetAt, type DockHandoff } from '../../AgentDock';
import { CreativeError, type CompanionCanvas, type CreativeAdapter } from './adapter';

export const money = (c: { value: number | null; known: boolean }) => c.known && c.value != null ? `¥${c.value.toFixed(3)}` : '用量未知';
export const pending = (p: Proposal) => p.status === 'pending' || p.status === 'deferred';
export const batchable = (p: Proposal) => pending(p) && p.kind !== 'text_edit' && p.kind !== 'merge' && !p.doubts.length && !p.candidates?.length && !p.origin.stale && !p.dependsOn.length && !p.conflicts.length;
export const editOf = (p: Proposal) => p.kind === 'text_edit' ? p.ops[0] as TextEdit & { op: string } : null;
export const kinds: Record<string, string> = { entity: '实体', event: '事件', merge: '合并', relation: '关系', rule: '规则', map_edit: '地图', itinerary: '人物经历', route: '路线', text_edit: '正文改稿' };

/** 引用事件：已选的是可删的小标签，下拉加一条。比原生多选框好用，事件多了也不乱。 */
export function EventPicker({ ids, snap, onChange }: { ids: string[]; snap: WorldSnapshot; onChange: (ids: string[]) => void }) {
  const rest = snap.events.filter(e => !ids.includes(e.id));
  return <div className="cn-chips">
    {ids.map(id => <span key={id} className="cn-chip">{snap.events.find(e => e.id === id)?.title ?? id.slice(0, 8)}<button type="button" aria-label="去掉这条引用" onClick={() => onChange(ids.filter(x => x !== id))}>×</button></span>)}
    {rest.length > 0 && <select aria-label="加一条引用事件" value="" onChange={e => { if (e.target.value) onChange([...ids, e.target.value]); }}><option value="">＋ 引用事件</option>{rest.map(e => <option key={e.id} value={e.id}>{e.title}</option>)}</select>}
    {!ids.length && !rest.length && <small className="cw-muted">世界观里还没有事件</small>}
  </div>;
}

/** 改稿对照：去掉前后相同的部分，只把改动的那一截标出来。 */
function DiffView({ before, after }: { before: string; after: string }) {
  let a = 0; while (a < before.length && a < after.length && before[a] === after[a]) a++;
  let b = 0; while (b < before.length - a && b < after.length - a && before[before.length - 1 - b] === after[after.length - 1 - b]) b++;
  const head = before.slice(0, a), tail = before.slice(before.length - b);
  const cut = (t: string, side: 'head' | 'tail') => t.length > 120 ? (side === 'head' ? '…' + t.slice(-120) : t.slice(0, 120) + '…') : t;
  return <div className="cn-diff">
    <p><span className="rh-micro">改前</span>{cut(head, 'head')}<del>{before.slice(a, before.length - b) || '（无）'}</del>{cut(tail, 'tail')}</p>
    <p><span className="rh-micro">改后</span>{cut(head, 'head')}<ins>{after.slice(a, after.length - b) || '（删去）'}</ins>{cut(tail, 'tail')}</p>
  </div>;
}

/** 依据和摘要开头差不多就不重复显示（服务端常把同一段话放在两处）。 */
const sameGist = (a: string, b?: string | null) => { const x = a.replace(/\s/g, ''), y = (b ?? '').replace(/\s/g, ''); return !!y && (x === y || x.startsWith(y.slice(0, 40)) || y.startsWith(x.slice(0, 40))); };

export function ProposalCard({ proposal: p, busy, decide, acceptText, source }: {
  proposal: Proposal; busy: boolean; decide: (p: Proposal, d: 'accepted' | 'rejected' | 'deferred', candidate?: number) => void;
  acceptText: (p: Proposal, text?: string) => void; source: (p: Proposal) => void;
}) {
  const edit = editOf(p), [after, setAfter] = useState(edit?.after ?? '');
  useEffect(() => setAfter(edit?.after ?? ''), [edit?.after]);
  return <article className="cw-proposal cw-pane">
    <span className="rh-micro">{kinds[p.kind] ?? p.kind} · {{ pending: '待确认', accepted: '已接受', rejected: '已拒绝', deferred: '暂缓' }[p.status]}</span>
    <h3>{p.title}</h3><p className="cn-sum">{p.summary}</p>
    {p.origin.source && <blockquote><button className="cw-link" onClick={() => source(p)}>回原文 · 第 {p.origin.source.para + 1} 段</button><p>{p.origin.source.quote}</p></blockquote>}
    {p.origin.why && !sameGist(p.origin.why, p.summary) && <details className="cn-why"><summary>依据</summary><p>{p.origin.why}</p></details>}
    {p.origin.stale && <p className="cw-muted">原文出处已过期，请先核对。</p>}
    {p.doubts.map((d, i) => <p key={i} className="cw-warn">待确认：{d}</p>)}
    {p.dependsOn.length > 0 && <p>依赖提议：{p.dependsOn.join('、')}（请先处理依赖项）</p>}
    {p.conflicts.map(c => <p key={c.id} className="cw-flag" data-sev={c.severity}>{c.severity === 'hard' ? '确定冲突' : '疑似冲突'}：{c.why}</p>)}
    {p.kind === 'itinerary' && <details><summary>人物、事件与路线</summary>{p.ops.map((op, i) => <p key={i}>{op.op === 'entity.add' ? `${({ person: '人物', place: '地点', item: '物件', org: '组织' } as Record<string, string>)[(op.entity as { kind?: string }).kind ?? ''] ?? '设定'}：${op.entity.name}` : op.op === 'event.add' ? `事件：${op.event.title} · ${op.event.what ?? ''}` : op.op === 'route.draw' ? '路线：已附行程路径' : op.op === 'relation.add' ? '人物关系：随提议一并提交' : '关联设定修改'}</p>)}{!p.conflicts.length && <p>本次硬检查未报告冲突；请同时核对疑点。</p>}</details>}
    {edit && p.unchanged && <p className="cn-diff-note"><span className="rh-micro">助手看过，这段不用改</span></p>}
    {edit && !p.unchanged && <>{edit.mode === 'continue' || !edit.before ? <p className="cn-diff-note"><span className="rh-micro">{edit.mode === 'continue' ? '接在本场末尾' : '起稿'}</span></p> : <DiffView before={edit.before} after={after} />}
      <details className="cn-diff-edit" open={after !== edit.after}><summary>改一改再接受</summary><textarea aria-label="修改后正文" value={after} onChange={e => setAfter(e.target.value)} rows={7} disabled={!pending(p)} /></details></>}
    {pending(p) ? <div className="cw-row">
      {edit && p.unchanged ? <button className="rh-btn" disabled={busy} onClick={() => acceptText(p)}>这里不用改</button>
        : edit ? <button className="rh-btn" disabled={busy} onClick={() => acceptText(p, after === edit.after ? undefined : after)}>接受{after !== edit.after ? '修改后的正文' : '改稿'}</button>
        : p.candidates?.length ? p.candidates.map((c, i) => <button key={i} className="rh-btn" disabled={busy} title={c.why} onClick={() => decide(p, 'accepted', i)}>选择：{c.label}</button>)
        : <button className="rh-btn" disabled={busy} onClick={() => decide(p, 'accepted')}>接受</button>}
      <button className="rh-btn" disabled={busy} onClick={() => decide(p, 'rejected')}>拒绝</button><button className="rh-btn" disabled={busy} onClick={() => decide(p, 'deferred')}>暂缓</button>
    </div> : <p className="cw-muted">{p.resolution ? `${p.resolution.by === 'agent' ? '系统' : '作者'}${{ accepted: '已接受', rejected: p.resolution.by === 'agent' ? '已作废' : '已拒绝', deferred: '暂缓' }[p.resolution.decision as string] ?? '已处理'}${p.resolution.reason ? '：' + p.resolution.reason : ''}` : '已处理'}</p>}
    {p.candidates?.map((c, i) => <p key={i}><b>{c.label}</b>：{c.why}</p>)}
  </article>;
}

export function OutlineEditor({ work, snap, save, busy, onDirty }: { work: Work; snap: WorldSnapshot; save: (o: Omit<Outline, 'state' | 'proposalIds'>, confirm: boolean) => Promise<void>; busy: boolean; onDirty?: (dirty: boolean) => void }) {
  const blankScene = () => ({ id: crypto.randomUUID(), title: '新场景', goal: '', eventIds: [] as string[], targetWords: null as number | null });
  const [draft, setDraft] = useState<Omit<Outline, 'state' | 'proposalIds'>>(() => {
    const current = work.chapters.map(c => ({ id: c.id, title: c.title, scenes: c.scenes.map(sc => ({ id: sc.id, title: sc.title, goal: sc.goal, eventIds: sc.eventIds, targetWords: sc.targetWords })) }));
    const chapters = structuredClone(work.outline?.chapters ?? current);
    const known = new Set(chapters.flatMap(c => c.scenes.map(sc => sc.id)));
    for (const c of current) {
      const missing = c.scenes.filter(sc => !known.has(sc.id));
      const existing = chapters.find(ch => ch.id === c.id);
      if (existing) existing.scenes.push(...missing);
      else if (missing.length) chapters.push({ ...c, scenes: missing });
    }
    return { logline: work.outline?.logline ?? '', pov: work.outline?.pov ?? '', ending: work.outline?.ending ?? '', chapters: chapters.length ? chapters : [{ id: crypto.randomUUID(), title: '第一章', scenes: [blankScene()] }] };
  });
  const [error, setError] = useState('');
  // 改过还没保存：告诉外面，切页时要提醒，不然会悄悄丢
  const first = useRef(true);
  useEffect(() => { if (first.current) { first.current = false; return; } onDirty?.(true); }, [draft]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => onDirty?.(false), []); // eslint-disable-line react-hooks/exhaustive-deps
  const submit = async (confirm: boolean) => { setError(''); try { await save(draft, confirm); onDirty?.(false); } catch (e) { setError((e as Error).message); } };
  return <div className="cw-pane cw-form"><h3>大纲 · {work.outline?.state === 'confirmed' ? '已确认' : '待确认'}</h3>
    {(['logline', 'pov', 'ending'] as const).map((key, i) => <label key={key}>{['主线', '视角', '结局方向'][i]}<textarea value={draft[key]} onChange={e => setDraft({ ...draft, [key]: e.target.value })} /></label>)}
    {draft.chapters.map((c, ci) => <fieldset key={c.id}><legend>第 {ci + 1} 章</legend><input aria-label={`第 ${ci + 1} 章标题`} value={c.title} onChange={e => setDraft({ ...draft, chapters: draft.chapters.map((x, i) => i === ci ? { ...x, title: e.target.value } : x) })} />
      {c.scenes.map((sc, si) => { const patch = (p: Partial<typeof sc>) => setDraft({ ...draft, chapters: draft.chapters.map((x, i) => i === ci ? { ...x, scenes: x.scenes.map((y, j) => j === si ? { ...y, ...p } : y) } : x) }); return <fieldset key={sc.id}><legend>场 {si + 1}</legend>
        <label>场景名<input value={sc.title} onChange={e => patch({ title: e.target.value })} /></label><label>目标<textarea value={sc.goal} onChange={e => patch({ goal: e.target.value })} /></label>
        <label>目标字数<input type="number" min="0" value={sc.targetWords ?? ''} onChange={e => patch({ targetWords: e.target.value ? Number(e.target.value) : null })} /></label>
        <div className="cn-field"><span>引用事件</span><EventPicker ids={sc.eventIds} snap={snap} onChange={ids => patch({ eventIds: ids })} /></div>
      </fieldset>; })}<button className="rh-btn" onClick={() => setDraft({ ...draft, chapters: draft.chapters.map((x, i) => i === ci ? { ...x, scenes: [...x.scenes, blankScene()] } : x) })}>＋ 场景</button>
    </fieldset>)}
    <button className="rh-btn" onClick={() => setDraft({ ...draft, chapters: [...draft.chapters, { id: crypto.randomUUID(), title: '新章', scenes: [blankScene()] }] })}>＋ 章节</button>
    <p className="cw-muted">确认大纲会建立章场，新设定仍留在待确认。</p>{error && <p role="alert">{error}</p>}
    <div className="cw-row"><button className="rh-btn" disabled={busy} onClick={() => void submit(false)}>保存大纲</button><button className="rh-btn is-solid" disabled={busy} onClick={() => void submit(true)}>确认大纲</button></div>
  </div>;
}

const REF_ZH: Record<NonNullable<CreativeViewing['ref']>['kind'], string> = { place: '地点', person: '人物', event: '事件', rule: '规则', scene: '场景', shot: '镜头', asset: '素材' };
/** 后端随这一句注入的上下文（41/44）：档案变动 / 看板现状 / 作者正在看 / 素材索引 / 作者点名素材。归并进折叠上下文条，不把注入正文刷进聊天气泡。 */
export function contextPart(text: string): { field: 'items' | 'board' | 'viewing'; value: string[] } | null {
  const t = text.trim();
  if (t.startsWith('档案变动：')) return { field: 'items', value: t.slice(5).replace(/。$/, '').split('；').map(x => x.trim()).filter(Boolean) };
  if (t.startsWith('作者正在看：')) return { field: 'viewing', value: [t.slice(6).trim()] };
  if (t.startsWith('作者左侧画布：')) return { field: 'viewing', value: [t.slice(7).split('；')[0].trim()] };
  if (t.startsWith('看板现状：')) return { field: 'board', value: [t.slice(5).trim()] };
  if (t.startsWith('素材索引：')) {
    const n = t.split('\n').slice(1).filter(l => l.trim() && !l.trim().startsWith('…')).length;
    return { field: 'items', value: [n ? `已附档案素材索引（${n} 份）` : '已附档案素材索引'] };
  }
  if (t.startsWith('作者点名素材：')) {
    const names = t.split('\n').slice(1).map(l => {
      const m = /^-\s*(?:\[公共库\s+[^\]]+\]\s*)?([^（：\n]+)/.exec(l.trim());
      return m ? `@ ${m[1].trim()}` : '';
    }).filter(Boolean);
    return { field: 'items', value: names.length ? names : ['已附点名素材'] };
  }
  return null;
}

/** 44：LiveWorld 传给小说、视频面的 @ 候选与一次性交接，原样转给 CreativeAssistant。 */
export type DockBridge = { assetAt: AssetAt; handoff: DockHandoff | null; onHandoffConsumed: (id: string) => void; onNextStep?: (step: NextStepAction, handoffId: string) => void | Promise<void> };

/** 46/48：撤销状态按 dossier + token 记在本地，刷新回放不再露出已失效的「撤销」按钮。 */
const undoKeyOf = (dossierId: string, save: WorldSaveReceipt) => `creative-undone:${dossierId}:${save.undoToken || (save.opIds ?? []).join(',')}`;
const isLocallyUndone = (dossierId: string, save: WorldSaveReceipt): boolean => {
  if (save.undone) return true;
  try { return localStorage.getItem(undoKeyOf(dossierId, save)) === '1'; } catch { return false; }
};
const markLocallyUndone = (dossierId: string, save: WorldSaveReceipt) => {
  try { localStorage.setItem(undoKeyOf(dossierId, save), '1'); } catch { /* ignore */ }
};

/** 46：顾问直接记入世界观后的回执：一行摘要 + 撤销。状态留在卡片里，按消息 key 只挂一张。 */
function SaveBar({ save, adapter, onUndone, label = '已记入' }: { save: WorldSaveReceipt; adapter: CreativeAdapter; onUndone: () => void; label?: string }) {
  const [state, setState] = useState<'idle' | 'busy' | 'done' | 'stale' | 'error'>(() => isLocallyUndone(adapter.dossierId, save) ? 'done' : 'idle'), [err, setErr] = useState('');
  const undo = async () => {
    if (state === 'busy' || state === 'done' || state === 'stale') return;
    setState('busy'); setErr('');
    // 48：有 opIds 时一并带上，服务端按逆序撤回本轮世界 / 正文 / 白模 / 镜头
    try { await adapter.undoWorld({ ...(save.undoToken ? { undoToken: save.undoToken } : {}), ...(save.opIds?.length ? { opIds: save.opIds } : {}) }); markLocallyUndone(adapter.dossierId, save); setState('done'); onUndone(); }
    catch (e) {
      if ((e as CreativeError).code === 'REVISION_STALE') { setState('stale'); onUndone(); return; }
      setState('error'); setErr((e as Error).message);
    }
  };
  return <div className="cw-save-bar" data-state={state}>
    <span className="cw-save-k">{label}</span>
    <span className="cw-save-sum" title={save.summary}>{save.summary}</span>
    {state === 'done' ? <em>已撤销</em> : state === 'stale' ? <em>已有后续修改</em>
      : <button type="button" className="cw-save-undo" disabled={state === 'busy'} onClick={() => void undo()}>{state === 'busy' ? '撤销中…' : state === 'error' ? '重试撤销' : '撤销'}</button>}
    {state === 'error' && <small className="cw-save-err" role="alert">没撤销成：{err}</small>}
  </div>;
}

/** 46：顾问建议的下一步：点了才把计划带到目标面，回放只渲染不触发。 */
function NextCard({ step, onGo }: { step: NextStepAction; onGo?: () => void | Promise<void> }) {
  const [going, setGoing] = useState(false);
  const go = async () => { if (going || !onGo) return; setGoing(true); try { await onGo(); } finally { setGoing(false); } };
  return <div className="cw-next-card">
    <button type="button" className="cw-next-go" disabled={going || !onGo} onClick={() => void go()}>{step.label} →</button>
    {step.plan && <p className="cw-next-plan">{step.plan}</p>}
  </div>;
}

/** 46：顾问工具的作者可读名；服务端给了 label 就用服务端的。 */
const TOOL_ZH: Record<string, string> = { save_world: '记入世界观', save_novel: '写进正文', save_stage: '摆白模镜头', focus_canvas: '切画布', suggest_next_step: '建议下一步' };

/** 49：花钱确认卡。未决的是唯一带按钮的一张；执行 / 跳过 / 失败都收敛成一行，不堆成一堵墙。 */
export function PaidApprovalCard({ approval: a, busy, onDecide }: {
  approval: PaidApproval; busy: boolean; onDecide: (a: PaidApproval, d: 'approve' | 'reject') => void;
}) {
  const inflight = a.status === 'approved' || busy;
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!inflight) { setElapsed(0); return; }
    const base = a.progress?.startedAt ? Date.parse(a.progress.startedAt) : Date.now();
    const tick = () => setElapsed(Math.max(0, Math.floor((Date.now() - (Number.isFinite(base) ? base : Date.now())) / 1000)));
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [inflight, a.progress?.startedAt]);
  if (a.status === 'pending' || a.status === 'approved') {
    const pct = a.progress?.ratio != null ? Math.max(6, Math.min(99, Math.round(a.progress.ratio * 100))) : null;
    return <div className="cr-pay-card" data-state={inflight ? 'busy' : 'pending'} role="group" aria-label="花钱确认">
      <span className="rh-micro">{inflight ? '执行中' : '先问你'} · 最高 ¥{a.estimatedMaxCny.toFixed(2)}{inflight && elapsed > 0 ? ` · 已用 ${elapsed}s` : ''}</span>
      <strong>{a.title}</strong>
      <p>{a.detail}</p>
      {inflight && <div className="cr-pay-prog" role="status" aria-live="polite">
        <div className="cr-pay-bar"><i style={{ width: `${pct ?? 18}%` }} data-indet={pct == null || undefined} /></div>
        <small>{a.progress?.stage || '正在执行，请稍候…'}{pct != null ? ` (${pct}%)` : ''}</small>
      </div>}
      <div className="cr-pay-act">
        <button type="button" className="rh-btn is-solid" disabled={inflight} onClick={() => onDecide(a, 'approve')}>{inflight ? '执行中…' : '允许执行'}</button>
        <button type="button" className="rh-btn" disabled={inflight} onClick={() => onDecide(a, 'reject')}>跳过</button>
        <small>按峰值保守估算，实际以扣费为准</small>
      </div>
    </div>;
  }
  if (a.status === 'executed') {
    const paid = a.cost?.known && a.cost.value != null ? `¥${a.cost.value.toFixed(2)}` : '用量未知';
    return <div className="cr-pay-line" data-state="done">
      <span className="cr-pay-k">已执行</span>
      <span className="cr-pay-t" title={a.title}>{a.title}</span>
      <span className="cr-pay-cost">{paid}</span>
      {a.resultSummary && <small title={a.resultSummary}>{a.resultSummary}</small>}
    </div>;
  }
  if (a.status === 'rejected') return <div className="cr-pay-line" data-state="off">
    <span className="cr-pay-k">已跳过</span><span className="cr-pay-t" title={a.title}>{a.title}</span>
  </div>;
  return <div className="cr-pay-line" data-state="fail" role="alert">
    <span className="cr-pay-k">没做成</span><span className="cr-pay-t" title={a.title}>{a.title}</span>
    <small>{a.error || '原因未知'}</small>
  </div>;
}

/** 49：输入框上方的常驻确认区：未决置前，已决最多展开最近 3 条。 */
export function PaidApprovalTray({ approvals, error, busyId, onDecide }: {
  approvals: PaidApproval[]; error?: string; busyId: string | null; onDecide: (a: PaidApproval, d: 'approve' | 'reject') => void;
}) {
  const [open, setOpen] = useState(false);
  const open_ = approvals.filter(a => a.status === 'pending' || a.status === 'approved');
  const decided = approvals.filter(a => a.status !== 'pending' && a.status !== 'approved');
  const shown = open ? decided : decided.slice(-3);
  if (!open_.length && !decided.length && !error) return null;
  return <section className="cr-pay" aria-label="花钱确认">
    {error && <p className="cr-pay-err" role="alert">{error}</p>}
    {open_.map(a => <PaidApprovalCard key={a.id} approval={a} busy={busyId === a.id} onDecide={onDecide} />)}
    {shown.map(a => <PaidApprovalCard key={a.id} approval={a} busy={false} onDecide={onDecide} />)}
    {decided.length > 3 && <button type="button" className="cr-pay-more" onClick={() => setOpen(o => !o)}>{open ? '收起早先的' : `更早 ${decided.length - 3} 条`}</button>}
  </section>;
}

/** 49：两档权限开关（输入框旁常驻）。托管开着时显示实时余量，点一下就能切回先问。 */
export function AutonomySwitch({ autonomy, busy, onMode }: {
  autonomy: AutonomyState | null; busy: boolean; onMode: (m: 'ask' | 'auto') => void;
}) {
  const mode = autonomy?.mode ?? 'ask';
  return <div className="cr-auto" role="group" aria-label="花钱权限">
    <button type="button" aria-pressed={mode === 'ask'} disabled={busy} title="花钱的动作（出图、出片、视频拆解）先出一张确认卡" onClick={() => onMode('ask')}>花钱先问</button>
    <button type="button" aria-pressed={mode === 'auto'} disabled={busy} title="累计花费 ≤ ¥5 的动作由解语花直接执行；超了自动回到先问" onClick={() => onMode('auto')}>
      {mode === 'auto' && autonomy ? `托管 · 剩 ¥${autonomy.remainingCny.toFixed(2)}` : '托管 · ¥5'}
    </button>
  </div>;
}

type AssistantMode = 'creative_writer' | 'creative_advisor' | 'creative_director' | 'creative_companion';
const MODE_ZH: Record<AssistantMode, string> = { creative_writer: '写作助手', creative_advisor: '设定顾问', creative_director: '分镜导演', creative_companion: '解语花' };
/** 48：解语花（统一外壳右栏）。canvas 随每句送出；label 是上下文条上显示的人话；slot 放在输入框上方的工具位（权限档）。 */
export type CompanionBridge = { canvas: CompanionCanvas; label: { kind: string; label: string } | null; slot?: ReactNode;
  /** 49：托管状态与花钱确认卡（外壳拉取并订阅，这里只渲染）。 */
  autonomy?: AutonomyState | null; autonomyBusy?: boolean; onAutonomyMode?: (m: 'ask' | 'auto') => void;
  approvals?: PaidApproval[]; approvalError?: string; approvalBusyId?: string | null; onDecide?: (a: PaidApproval, d: 'approve' | 'reject') => void;
  /** 50：点「新会话」或创建新 run 时同步外壳的 autoRunId / 托管态。 */
  onRunChange?: (runId: string | null) => void };
export function CreativeAssistant({ adapter, workId, sceneId, placeId, viewing, onUpdate, onBoard, focusLog, refLog, initialMode = 'creative_writer', modes = ['creative_writer', 'creative_advisor'], assetOptions, assetAt, handoff, onHandoffConsumed, onNextStep, canAutoRun = true, commandOptions, onWorkflow, companion }: { initialMode?: AssistantMode;
  /** 48：给了就以解语花身份运行：走 assistant/turns，带左画布上下文，不挂跳面卡。 */ companion?: CompanionBridge; modes?: AssistantMode[]; placeId?: string;
  /** 46：顾问回复里的「下一步」被点了：宿主把计划交接到目标面。handoffId 稳定（按消息 key）。 */ onNextStep?: (step: NextStepAction, handoffId: string) => void | Promise<void>;
  /** 46：目标上下文齐备时才允许 autoRun 交接直接发送。默认 true。 */ canAutoRun?: boolean;
  /** 44：本地素材 + 公共库的 @ 候选（LiveWorld 统一准备）。 */ assetAt?: AssetAt;
  /** 44：从公共资产库「带去使用」的一次性交接。 */ handoff?: DockHandoff | null; onHandoffConsumed?: (id: string) => void;
  /** 41：作者此刻正在看的对象，随每一句一起送给助手。 */ viewing?: CreativeViewing | null; adapter: CreativeAdapter; workId?: string; sceneId?: string; onUpdate: () => void;
  /** §14.9：拆解逐镜的 focus（按到达顺序）。每写完一镜，对话里就多一行，不用等整轮回复。 */ focusLog?: BoardFocus[];
  /** §14.10：后台拆解拆好 / 失败（creative.ref）。 */ refLog?: RefEvent[];
  /** 1D：顾问交了提议，回复下挂「在看板上看」，点了在世界观面画虚影。 */ onBoard?: (proposalId: string) => void;
  /** 41 第二批：@ 下拉候选列表（来自 asset-tree）。 */ assetOptions?: { id: string; versionId: string; name: string; kind: string }[];
  /** 41 第二批：/ 命令清单。 */ commandOptions?: KernelCommand[];
  /** 41：workflow 类命令由宿主直接调对应接口，返回一行结果。 */ onWorkflow?: (id: string, args: Record<string, string>) => Promise<string> }) {
  const [mode, setMode] = useState<AssistantMode>(companion ? 'creative_companion' : initialMode);
  const isCompanion = mode === 'creative_companion';
  const comp = useRef(companion); comp.current = companion;
  const fresh = useRef(false); // 「新会话」后下一句让服务端另开一条 companion 会话
  // 46：交接到达时回到本面的默认角色（小说面 = 写作助手），免得计划发给了作者刚切过去的顾问
  useEffect(() => { if (handoff && !companion) setMode(initialMode); }, [handoff?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // 「助手会看到」：换了对象就重新默认带上；作者可以对这一句关掉
  const viewKey = companion ? `${companion.canvas.face ?? ''}:${companion.label?.kind ?? ''}:${companion.label?.label ?? ''}` : viewing ? `${viewing.face}:${viewing.ref?.kind ?? ''}:${viewing.ref?.id ?? ''}` : '';
  const [muted, setMuted] = useState(false);
  useEffect(() => { setMuted(false); }, [viewKey]);
  const sending = viewing && !muted ? viewing : null;
  const [events, setEvents] = useState<DockEvent[]>([]), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [usage, setUsage] = useState<{ input: number; output: number; cacheRead: number; cost: number | null } | null>(null);
  // 每个助手角色各自选型号，按账号记住（DSH 运行层）
  const role = ({ creative_advisor: 'advisor', creative_writer: 'writer', creative_director: 'director', creative_companion: 'companion' } as const)[mode];
  const [catalog, setCatalog] = useState<Awaited<ReturnType<NonNullable<CreativeAdapter['models']>>> | null>(null);
  const [prefs, setPrefs] = useState<Partial<Record<'advisor' | 'writer' | 'director' | 'companion', string>>>({});
  useEffect(() => {
    if (!adapter.models) return;
    void Promise.all([adapter.models(), adapter.modelPrefs?.() ?? { prefs: {} }]).then(([m, p]) => { setCatalog(m); setPrefs(p.prefs); }).catch(() => setCatalog(null));
  }, [adapter]);
  const model = prefs[role] ?? catalog?.default;
  const pickModel = (id: string) => { setPrefs(p => ({ ...p, [role]: id })); void adapter.setModelPref?.(role, id).catch(e => setError(`型号没存上：${(e as Error).message}`)); };
  const epoch = useRef(0), running = useRef(false), update = useRef(onUpdate); update.current = onUpdate;
  const board = useRef(onBoard); board.current = onBoard;
  const next = useRef(onNextStep); next.current = onNextStep;
  // 这个会话交过的提议：挂在对话末尾，作者一点就画到看板上
  const chips = async (id: string) => {
    if (!board.current) return;
    const { proposals } = await adapter.proposals({ status: 'pending', limit: '20' }).catch(() => ({ proposals: [] as Proposal[] }));
    const mine = proposals.filter(p => p.runId === id && !['route', 'text_edit'].includes(p.kind));
    setEvents(xs => [...xs, ...mine.filter(p => !xs.some(x => x.id === `board:${p.id}`)).map(p => ({ id: `board:${p.id}`, kind: 'card' as const,
      body: <button className="cw-link cw-board-chip" onClick={() => board.current?.(p.id)}>在看板上看《{p.title}》 ↗</button> }))]);
  };
  // 29：同一个会话里续着聊；「新会话」才另开一个 run
  const runId = useRef<string | null>(null), lastUrl = useRef<string | null>(null);
  const follow = async (id: string, token: number) => {
    let after = 0, last = false, ctxId: string | null = null;
    while (epoch.current === token) {
      try {
        const page = await adapter.runEvents(id, after);
        if (epoch.current !== token) return;
        for (const ev of page.events) {
          if (ev.seq <= after) continue;
          after = ev.seq;
          const p = ev.payload, msg = p.message ?? p;
          const text = Array.isArray(msg.content) ? msg.content.map((b: { text?: string }) => b.text ?? '').join('') : typeof msg.content === 'string' ? msg.content : '';
          const key = `${id}:${ev.seq}`;
          // 41：注入的上下文（可能分成好几条消息到）并进同一块「一并告诉了助手」，挂在作者这句前面
          const part = (ev.action === 'user/message' || ev.action === 'system/message') ? contextPart(text || String(p.text ?? '')) : null;
          if (part) {
            const cid: string = ctxId ?? `ctx:${key}`; ctxId = cid;
            setEvents(xs => {
              const i = xs.findIndex(x => x.id === cid);
              const cur = i >= 0 ? xs[i] as Extract<DockEvent, { kind: 'context' }> : { id: cid, kind: 'context' as const, items: [] as string[] };
              const next = part.field === 'items' ? { ...cur, items: [...cur.items, ...part.value.filter(v => !cur.items.includes(v))] } : { ...cur, [part.field]: part.value[0] };
              return i >= 0 ? xs.map((x, k) => k === i ? next : x) : [...xs, next];
            });
            continue;
          }
          // DSH 每轮自带的运行时快照（工作目录、沙箱策略）是给模型的，不是作者说的话
          if (ev.action === 'user/message' && text.startsWith('Current runtime context.')) continue;
          if (text && ev.action === 'user/message') { ctxId = null; setEvents(xs => xs.some(x => x.id === key) ? xs : [...xs, { id: key, kind: 'user', text, at: '' }]); }
          if (text && ev.action === 'assistant/message') setEvents(xs => xs.some(x => x.id === key) ? xs : [...xs, { id: key, kind: 'agent', text, at: '' }]);
          // 46：结构化字段挂在回复下方；实时与回放走同一条路径，按消息 key 去重。回放只渲染，不自动跳转
          if (ev.action === 'assistant/message') {
            const save = (p.worldSave ?? msg.worldSave) as WorldSaveReceipt | undefined, step = (p.nextStep ?? msg.nextStep) as NextStepAction | undefined;
            if (save?.undoToken || save?.opIds?.length) setEvents(xs => xs.some(x => x.id === `save:${key}`) ? xs : [...xs, { id: `save:${key}`, kind: 'card' as const,
              body: <SaveBar save={save} adapter={adapter} label={isCompanion ? '已落盘' : '已记入'} onUndone={() => update.current()} /> }]);
            // 48：解语花自己用 focus_canvas 把画布带过去，不再挂逼人点的跳面卡
            if (step?.label && !isCompanion) setEvents(xs => xs.some(x => x.id === `next:${key}`) ? xs : [...xs, { id: `next:${key}`, kind: 'card' as const,
              body: <NextCard step={step} onGo={() => next.current?.(step, `next:${key}`)} /> }]);
          }
          // §14.8：下载要登录时，回复下挂「打开素材浏览器」；网址取作者最近贴的链接
          if (ev.action === 'user/message') { const m = /https?:\/\/[^\s，。]+/.exec(text); if (m) lastUrl.current = m[0]; }
          if (ev.action === 'assistant/message' && /素材浏览器/.test(text) && lastUrl.current) { const url = lastUrl.current; setEvents(xs => xs.some(x => x.id === `browser:${key}`) ? xs : [...xs, { id: `browser:${key}`, kind: 'card' as const,
            body: <span className="cw-row"><button className="rh-btn is-solid" onClick={() => void adapter.browserOpen(url).then(() => setError(''), e => setError(`素材浏览器没打开：${(e as Error).message}`))}>打开素材浏览器</button><small className="cw-muted">在弹出的窗口里自己登录（扫码或输密码），登完关掉窗口，再说「下载这个」。</small></span> }]); }
          // 过程可见（DSH 事件流）：想法、中间说的话、工具调用/结果、系统提示。默认折叠，点开展开。
          if (ev.action === 'assistant/progress' && p.text) setEvents(xs => xs.some(x => x.id === key) ? xs : [...xs, { id: key, kind: 'note', text: String(p.text), at: '' }]);
          if (ev.action === 'assistant/reasoning' && p.text) setEvents(xs => xs.some(x => x.id === key) ? xs : [...xs, { id: key, kind: 'think', text: String(p.text), at: '' }]);
          if (ev.action === 'system/message' && p.text) setEvents(xs => xs.some(x => x.id === key) ? xs : [...xs, { id: key, kind: 'note', text: String(p.text), at: '' }]);
          if (ev.action === 'tool/call') { const cid = String(p.callId ?? key); setEvents(xs => xs.some(x => x.id === `tool:${cid}`) ? xs : [...xs, { id: `tool:${cid}`, kind: 'tool', action: String(p.name ?? ''), label: String(p.label ?? TOOL_ZH[String(p.name ?? '')] ?? p.name ?? '创作工具'), detail: p.input ? String(p.input) : undefined, state: 'running' }]); }
          if (ev.action === 'tool/result') { const cid = String(p.callId ?? ''); setEvents(xs => { const i = cid ? xs.findIndex(x => x.id === `tool:${cid}`) : xs.map(x => x.kind === 'tool' && x.action === p.name && x.state === 'running').lastIndexOf(true); if (i < 0) return xs; const t = xs[i] as Extract<typeof xs[number], { kind: 'tool' }>; const next = [...xs]; next[i] = { ...t, state: p.ok === false ? 'failed' : 'done', detail: String(p.text ?? ''), ms: typeof p.ms === 'number' ? p.ms : t.ms }; return next; }); }
          if (ev.action === 'usage' && typeof p.inputTokens === 'number') setUsage({ input: Number(p.inputTokens), output: Number(p.outputTokens ?? 0), cacheRead: Number(p.cacheReadTokens ?? 0), cost: typeof p.costCny === 'number' ? p.costCny : null });
        }
        if (page.hasMore) continue;
        const status = await adapter.runState(id);
        if (epoch.current !== token) return;
        setError('');
        // 结束前最后一句回复可能刚好晚于上一次取事件：看到结束后再取一遍再停
        if (['completed', 'failed', 'cancelled', 'interrupted'].includes(status.state) && !last) { last = true; continue; }
        if (['completed', 'failed', 'cancelled', 'interrupted'].includes(status.state)) { setBusy(false); running.current = false; update.current(); void chips(id); return; }
        setBusy(true); running.current = true;
      } catch (e) { if (epoch.current === token) setError(`会话连接中断，正在重连：${(e as Error).message}`); }
      await new Promise(r => setTimeout(r, 1500));
    }
  };
  useEffect(() => {
    const token = ++epoch.current; setEvents([]); setError(''); setBusy(false); setUsage(null); running.current = false;
    adapter.runs().then(({ runs }) => { if (epoch.current !== token) return; const last = runs.find(r => r.mode === mode); runId.current = last?.id ?? null; if (last) void follow(last.id, token); }).catch(e => setError(e.message));
    return () => { epoch.current++; };
  }, [adapter, mode]); // eslint-disable-line react-hooks/exhaustive-deps
  // 拆解逐镜出结果：focus 里每来一镜「视觉拆解 镜 N」就在对话里记一行（刷新后不留，完整表在素材夹 .md）
  useEffect(() => {
    const add = (focusLog ?? []).flatMap(f => { const m = /^视觉拆解 镜 (\d+)/.exec(f.step); return m && f.detail && f.runId === runId.current ? [{ id: `shot:${f.runId}:${m[1]}`, kind: 'note' as const, text: `镜 ${m[1]}${f.progress?.total ? `/${f.progress.total}` : ''} · ${f.detail}`, at: '' }] : []; });
    if (add.length) setEvents(xs => { const have = new Set(xs.map(x => x.id)), fresh = add.filter(a => !have.has(a.id)); return fresh.length ? [...xs, ...fresh] : xs; });
  }, [focusLog]);
  useEffect(() => {
    // 去重命中别人正在拆的那份时 runId 不是这个会话的：对话里提到过这个文件名也算
    const said = events.map(e => 'text' in e ? e.text : '').join('\n');
    const vid = (r: RefEvent) => r.name.split('__').pop()?.replace(/^[a-z]+-/, '') ?? r.name; // 「…__bilibili-BV1BobV6kEpX」→ 视频号；对话里贴过同一个视频也算
    const add = (refLog ?? []).filter(r => (r.runId && r.runId === runId.current) || said.includes(r.name) || said.includes(vid(r))).map(r => ({ id: `ref:${r.name}:${r.state}`, kind: 'note' as const,
      text: r.state === 'ready' ? `拆好了：${r.name} · ${r.total} 镜${r.summary ? ` · ${r.summary}` : ''}` : `拆解没成：${r.failure ?? '原因未知'}（已拆 ${r.done}/${r.total}）`, at: '' }));
    if (add.length) setEvents(xs => { const have = new Set(xs.map(x => x.id)), fresh = add.filter(a => !have.has(a.id)); return fresh.length ? [...xs, ...fresh] : xs; });
  }, [refLog]);
  /** 返回是否真的发出去了（46：AgentDock 的 autoRun 交接只在 true 时消费）。idemKey 透传给后端，重试复用同一键。 */
  const send = async (text: string, attach?: AssetPick[], idemKey?: string): Promise<boolean> => {
    if (running.current) { setError('助手仍在工作，请等本轮完成。'); return false; }
    running.current = true; setBusy(true); setError('');
    const attachBody = attach?.map(a => ({ assetId: a.assetId, versionId: a.versionId }));
    let run: { id: string };
    try {
      const id = runId.current;
      if (isCompanion && comp.current) {
        // 48：assistant/turns 不收 attach：点名素材写进这一句，第一件同时作为画布上的素材焦点
        const c = comp.current.canvas, names = attach?.map(a => `《${a.name}》（${a.assetId}）`).join('、');
        const canvas: CompanionCanvas = muted ? { face: c.face, autonomyMode: c.autonomyMode } : { ...c, ...(attach?.[0] ? { assetId: attach[0].assetId } : {}) };
        const r = await adapter.companionTurn({ query: names ? `${text}\n\n参考素材：${names}` : text, canvas, ...(model ? { model } : {}), ...(fresh.current || !id ? { newSession: fresh.current } : {}) }, idemKey);
        fresh.current = false; run = { id: r.id };
        if (id && r.id !== id) setEvents([]);
        comp.current.onRunChange?.(r.id);
      } else {
      if (id) await adapter.sayAssistant(id, text, undefined, sending, attachBody, idemKey);
      run = id ? { id } : await adapter.startAssistant(text, mode, workId, sceneId, placeId, model, sending, attachBody, idemKey);
      }
      runId.current = run.id;
    }
    catch (e) { running.current = false; setBusy(false); setError((e as Error).message); return false; }
    // 已发出：不等这一轮跑完就回报成功；事件流接着读，已显示的按 key 去重
    const token = ++epoch.current; void follow(run.id, token);
    return true;
  };
  // / 命令：workflow 前端直接调接口，结果记成一行工具事件；tool 只有模型能调，交给助手按参数去调
  const runCommand = async (cmd: KernelCommand, args: Record<string, string>) => {
    if (cmd.kind === 'workflow' && onWorkflow) {
      const id = `cmd:${cmd.id}:${Date.now()}`, t0 = performance.now();
      const argText = Object.values(args).join(' · ');
      setEvents(xs => [...xs, { id, kind: 'tool', action: cmd.id, label: argText ? `${cmd.label} · ${argText}` : cmd.label, state: 'running' }]);
      const done = (state: 'done' | 'failed', detail: string) => setEvents(xs => xs.map(x => x.id === id ? { ...x, state, detail, ms: performance.now() - t0 } as DockEvent : x));
      try { done('done', await onWorkflow(cmd.id, args)); } catch (e) { done('failed', `没成：${(e as Error).message}`); }
      return;
    }
    const name = cmd.id.replace(/^[a-z]+:/, '');
    const argText = Object.entries(args).map(([k, v]) => `${k}=${v}`).join('，');
    await send(`请调用「${cmd.label}」（${name}）${argText ? `，参数：${argText}` : ''}。`);
  };
  const controls = <>{modes.length > 1 && <select aria-label="助手角色" disabled={busy} value={mode} onChange={e => setMode(e.target.value as typeof mode)}>{modes.map(m => <option key={m} value={m}>{MODE_ZH[m]}</option>)}</select>}
    {companion?.slot}
    <button className="rh-btn" disabled={busy || !events.length} onClick={() => { epoch.current++; runId.current = null; fresh.current = isCompanion; setEvents([]); setError(''); comp.current?.onRunChange?.(null); }} title="清掉这段对话，下一句另开一个会话">新会话</button></>;
  // 49：权限档在输入框旁常驻；花钱确认卡贴在输入框上方（对话流之外，不随回复滚走）
  const aboveInput = isCompanion && companion && (companion.autonomy !== undefined || companion.approvals?.length)
    ? <div className="cr-pay-tray-wrap">
      {companion.onAutonomyMode && <AutonomySwitch autonomy={companion.autonomy ?? null} busy={!!companion.autonomyBusy} onMode={companion.onAutonomyMode} />}
      {companion.onDecide && <PaidApprovalTray approvals={companion.approvals ?? []} error={companion.approvalError} busyId={companion.approvalBusyId ?? null} onDecide={companion.onDecide} />}
    </div> : undefined;
  return <>{error && <p className="cw-ad-err" role="alert">{error}</p>}
    <AgentDock name={MODE_ZH[mode]} context={isCompanion ? (companion?.label ? { kind: companion.label.kind, label: companion.label.label, muted, onToggle: () => setMuted(m => !m) } : null) : viewing?.ref ? { kind: REF_ZH[viewing.ref.kind], label: viewing.ref.label + (viewing.ref.version ? ` · v${viewing.ref.version}` : ''), muted, onToggle: () => setMuted(m => !m) } : null} target={isCompanion ? '当前档案 · 常驻会话' : '当前世界观 · 真实会话'} actions={controls} plan={{ stages: isCompanion ? ['听想法', '直接落盘', '带到画布'] : mode === 'creative_advisor' ? ['一起聊', '记入世界观', '下一步'] : ['阅读资料', '提出建议', '作者确认'], current: 0 }} events={events} busy={busy}
      suggestions={isCompanion ? [{ id: 'idea', label: '说个故事碎片', fill: '我有个想法：' }, { id: 'write', label: '接着写这一场', fill: '接着写这一场。' }, { id: 'stage', label: '把这场摆成分镜', fill: '把这一场摆成白模舞台和镜头。' }]
        : mode === 'creative_director' ? [{ id: 'cut', label: '拆镜头', fill: '把这一场拆成镜头。' }]
        : mode === 'creative_advisor' ? [{ id: 'open', label: '先聊个故事开头', fill: '我想先聊聊这个故事怎么开头：' }, { id: 'sort', label: '帮我理一下人物和地点', fill: '帮我理一下现在有哪些人物和地点，哪些还没定下来。' }]
        : [{ id: 'add', label: '加人物', fill: '加一个人物：请提出与现有事件、路线接得上的经历，先做硬检查再提交提议。' }]}
      onSend={(text, attach, idemKey) => send(text, attach, idemKey)} assetOptions={assetOptions} assetAt={assetAt} handoff={handoff} onHandoffConsumed={onHandoffConsumed} canAutoRun={canAutoRun} commandOptions={commandOptions} onCommand={(cmd, args) => void runCommand(cmd, args)} aboveInput={aboveInput} footnote={<>{catalog && <select className="ad-model" aria-label="模型" title={runId.current ? '换型号从下一个新会话起生效' : '这个助手用的模型'} disabled={busy} value={model} onChange={e => pickModel(e.target.value)}>
      {catalog.groups.map(g => <optgroup key={g.provider} label={g.label}>{g.models.map(m => <option key={m.id} value={m.id}>{m.label}{m.reasoning ? ' · 思考' : ''}</option>)}</optgroup>)}</select>}
      <span>{usage ? `用量 ${(usage.input + usage.output).toLocaleString()} tok${usage.cacheRead ? `（缓存 ${usage.cacheRead.toLocaleString()}）` : ''} · ${usage.cost === null ? '花费未知' : `¥${usage.cost.toFixed(4)}`}` : isCompanion ? '解语花直接落盘，每轮都能一键撤销' : mode === 'creative_advisor' ? '已定内容会直接记入世界观，随时可一键撤销' : 'AI 只提议，接受后才入账或落笔'}</span></>} />
  </>;
}
