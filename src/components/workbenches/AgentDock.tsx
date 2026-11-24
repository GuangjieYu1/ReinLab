import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Mobius } from '../rhine/RhineMark';
import { SignalDot } from '../rhine/primitives';
import { RichBlocks } from './richText';
import type { KernelCommand } from '../../../packages/contracts/src/asset';
import './agent-dock.css';

// Agent 坞 · 所有工作台共用（设计语言 §7）。
// 自上而下：头部（维护对象）→ 计划 → 建议动作 → 对话流（消息、折叠成一行的工具调用、审批卡）→ 输入框。
// 按钮与 Agent 共用动作表：宿主把动作的执行过程写成事件，这里只负责呈现。

export type Risk = 'read' | 'write' | 'danger';
export type DockEvent =
  | { id: string; kind: 'user'; text: string; at: string }
  | { id: string; kind: 'agent'; text: ReactNode; at: string }
  | { id: string; kind: 'tool'; action: string; label: string; detail?: string; state: 'running' | 'done' | 'failed'; ms?: number }
  | { id: string; kind: 'think'; text: string; at: string }
  | { id: string; kind: 'approval'; action: string; title: string; effects: string[]; risk: Risk; state: 'pending' | 'approved' | 'rejected' | 'expired'; onApprove: () => void; onReject: () => void }
  | { id: string; kind: 'card'; body: ReactNode }
  /** 操作提示：用户在页面上做了什么（改名、删除、移除材料……）。一行灰字，不是聊天，不算「你说」。 */
  | { id: string; kind: 'note'; text: string; at: string }
  /** 随这一句一起送给助手的看板变动（「档案变动：…」）和「正在看」：一块小清单，不是聊天。 */
  | { id: string; kind: 'context'; viewing?: string; board?: string; items: string[] };

/** 输入框上方的「助手会看到」：正在看的对象，可以对这一句关掉。 */
export type DockContext = { label: string; kind: string; muted: boolean; onToggle: () => void };

/** 新事件（id 可省略，由宿主生成）。对联合类型逐个去掉 id。 */
export type DockDraft = DockEvent extends infer E ? E extends DockEvent ? Omit<E, 'id'> & { id?: string } : never : never;

/** 建议动作：onClick 直接执行；给了 fill 就只把这段文字填进输入框，等你补全后再发。 */
export type Suggestion = { id: string; label: string; onClick?: () => void; fill?: string; hint?: string };

const KIND_ZH: Record<string, string> = { text: '文本', image: '图片', model: '模型', video: '视频', geo: '地理', audio: '音频' };
const RISK_LABEL: Record<Risk, string> = { read: '只读', write: '写入 · 需审批', danger: '危险 · 只能你点' };

/** 放大：助手占半屏（所有工作台共用一个开关，存在 html[data-ad-wide] 上，刷新后保留）。 */
const WIDE_KEY = 'reinlab.ad-wide';
const applyWide = (on: boolean) => { if (on) document.documentElement.setAttribute('data-ad-wide', ''); else document.documentElement.removeAttribute('data-ad-wide'); };
if (typeof window !== 'undefined') applyWide(window.localStorage?.getItem(WIDE_KEY) === '1');

export type AssetPick = { assetId: string; versionId: string; name: string };

export default function AgentDock({ name, target, plan, suggestions, events, busy, loop, onSend, placeholder = '对助手说，或用 / 调用动作', footnote, actions, context, assetOptions, commandOptions, onCommand }: {
  name: string; target: string;
  plan: { stages: string[]; current: number };
  suggestions: Suggestion[];
  events: DockEvent[];
  busy: boolean;
  /** 循环正在运行时显示莫比乌斯（设计语言 §6.2）。 */
  loop?: { stages: string[]; current: number } | null;
  onSend: (text: string, attach?: AssetPick[]) => void;
  placeholder?: string; footnote?: React.ReactNode;
  /** 头部右侧的小控件（切换角色、新会话……），和名字同一行。 */
  actions?: ReactNode;
  /** 41：发这句话时一起带给助手的上下文（正在看什么）。 */
  context?: DockContext | null;
  /** 41 第二批：@ 下拉候选列表。 */
  assetOptions?: { id: string; versionId: string; name: string; kind: string }[];
  /** 41 第二批：/ 命令候选列表。 */
  commandOptions?: KernelCommand[];
  /** 选了一条命令：不缺参数、不花钱的直接调；否则先弹小表单，确认后再调。没给就只把命令写进输入框。 */
  onCommand?: (cmd: KernelCommand, args: Record<string, string>) => void;
}) {
  const [draft, setDraft] = useState('');
  const [planOpen, setPlanOpen] = useState(false);
  const [wide, setWide] = useState(() => typeof document !== 'undefined' && document.documentElement.hasAttribute('data-ad-wide'));
  const toggleWide = () => setWide(v => { const n = !v; applyWide(n); try { window.localStorage.setItem(WIDE_KEY, n ? '1' : '0'); } catch { /* 隐私模式不存 */ } window.dispatchEvent(new window.Event('resize')); return n; });
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const [attach, setAttach] = useState<AssetPick[]>([]);
  const [atQuery, setAtQuery] = useState<string | null>(null);     // @ 菜单开着时的过滤词
  const [slashQuery, setSlashQuery] = useState<string | null>(null); // / 菜单开着时的过滤词
  const [cmdForm, setCmdForm] = useState<{ cmd: KernelCommand; values: Record<string, string> } | null>(null);
  const use = (s: Suggestion) => { if (s.fill !== undefined) { setDraft(s.fill); requestAnimationFrame(() => { const el = input.current; if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } }); } else s.onClick?.(); };
  useEffect(() => { const el = list.current; if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' }); }, [events.length, busy]);
  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    const text = draft.trim();
    if (!text) return;
    onSend(text, attach.length ? attach : undefined);
    setDraft('');
    setAttach([]);
  };
  const handleKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Escape') { setAtQuery(null); setSlashQuery(null); return; }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); return; }
  };
  const handleChange = (val: string) => {
    setDraft(val);
    // Check if the last typed char triggers @ or /
    const at = val.lastIndexOf('@');
    // 「/」只在开头或空白后面才算命令，免得「1/2」也弹菜单
    const sl = /(^|\s)\/[^\s/]*$/.test(val) ? val.lastIndexOf('/') : -1;
    if (at >= 0 && at > sl && !val.slice(at + 1).includes(' ')) {
      setAtQuery(val.slice(at + 1)); setSlashQuery(null);
    } else if (sl >= 0 && sl > at && !val.slice(sl + 1).includes(' ')) {
      setSlashQuery(val.slice(sl + 1)); setAtQuery(null);
    } else {
      setAtQuery(null); setSlashQuery(null);
    }
  };
  const pickAsset = (a: { id: string; versionId: string; name: string }) => {
    setAttach(prev => prev.some(x => x.assetId === a.id) ? prev : [...prev, { assetId: a.id, versionId: a.versionId, name: a.name }]);
    setDraft(d => d.slice(0, d.lastIndexOf('@')));
    setAtQuery(null);
    input.current?.focus();
  };
  const pickCommand = (cmd: KernelCommand) => {
    setSlashQuery(null);
    if (!onCommand) { setDraft(d => d.slice(0, d.lastIndexOf('/')) + `/${cmd.id} `); input.current?.focus(); return; }
    setDraft(d => d.slice(0, d.lastIndexOf('/')).trimEnd());
    const needsForm = (cmd.params.required?.length ?? 0) > 0 || cmd.costCny != null;
    if (!needsForm) { onCommand(cmd, {}); return; }
    // 有候选项的参数默认填第一项（宿主把当前选中的对象排在第一位）
    const values: Record<string, string> = {};
    for (const [k, p] of Object.entries(cmd.params.properties)) values[k] = p.enum?.[0] ?? '';
    setCmdForm({ cmd, values });
  };
  const runForm = () => {
    if (!cmdForm || !onCommand) return;
    const args = Object.fromEntries(Object.entries(cmdForm.values).filter(([, v]) => v.trim()));
    onCommand(cmdForm.cmd, args);
    setCmdForm(null);
  };
  const missing = cmdForm ? (cmdForm.cmd.params.required ?? []).filter(k => !cmdForm.values[k]?.trim()) : [];
  const filteredAssets = assetOptions?.filter(a => !atQuery || a.name.includes(atQuery)) ?? [];
  const filteredCmds = [...(commandOptions ?? [])].sort((x, y) => (x.kind === 'workflow' ? 0 : 1) - (y.kind === 'workflow' ? 0 : 1)).filter(c => !slashQuery || c.label.includes(slashQuery) || c.hint?.includes(slashQuery) || c.keys?.some((k: string) => k.includes(slashQuery!)));
  return (
    <aside className="ad rh-panel" data-wb-panel aria-label={`${name} · Agent 坞`}>
      {/* 一行头部：身份块 + 名字 · 计划进度（点开看阶段）+ 宿主控件 + 状态 + 放大 */}
      <header className="ad-head">
        <span className="ad-block">AI<i /></span>
        <button className="ad-title" onClick={() => setPlanOpen(v => !v)} aria-expanded={planOpen} title={`${target}\n点开看计划`}>
          <strong>{name}</strong><span className="ad-step">{plan.stages[plan.current] ?? ''} · {plan.current + 1}/{plan.stages.length}</span>
        </button>
        {actions && <div className="ad-actions">{actions}</div>}
        <SignalDot state={busy ? 'wait' : 'on'} label={busy ? '工作中' : '在线'} />
        <button className="ad-wide" onClick={toggleWide} aria-pressed={wide} title={wide ? '还原' : '放大到半屏'}>{wide ? '⤡' : '⤢'}</button>
      </header>
      {planOpen && <section className="ad-plan">
        <span className="rh-micro ad-target">{target}</span>
        <div className="rh-rail" aria-hidden="true">{plan.stages.map((_, i) => <i key={i} className={i < plan.current ? 'is-done' : i === plan.current ? 'is-now' : ''} />)}</div>
        <ol className="ad-plan-list">{plan.stages.map((s, i) => <li key={s} data-state={i < plan.current ? 'done' : i === plan.current ? 'now' : undefined}><em>{String(i + 1).padStart(2, '0')}</em>{s}</li>)}</ol>
      </section>}

      {loop && <div className="ad-loop"><Mobius stages={loop.stages} current={loop.current} running width={200} /></div>}

      <div className="ad-stream" ref={list} aria-live="polite">
        {events.map(e => <Event key={e.id} e={e} />)}
        {busy && <div className="ad-typing"><i /><i /><i /></div>}
      </div>

      {suggestions.length > 0 && <div className="ad-suggest" role="group" aria-label="建议动作">
        {suggestions.map(s => <button key={s.id} className="rh-btn is-ghost" onClick={() => use(s)} title={s.hint} disabled={busy && s.fill === undefined}>{s.label}</button>)}
      </div>}

      {context && <div className="ad-ctx" data-muted={context.muted || undefined}>
        <span className="ad-ctx-k">助手会看到</span>
        <button type="button" className="ad-ctx-chip" onClick={context.onToggle} aria-pressed={!context.muted}
          title={context.muted ? '点一下：这句话带上它' : '点一下：这句话不带它'}>
          <i aria-hidden="true" /><em>{context.kind}</em><b>{context.label}</b><span aria-hidden="true">{context.muted ? '＋' : '×'}</span>
        </button>
        <small>{context.muted ? '这句不带' : '你说「这里」「这个」时指它'}</small>
      </div>}
      {attach.length > 0 && <div className="ad-attach">
        <span className="ad-ctx-k">@ 素材</span>
        {attach.map(a => <span key={a.assetId} className="ad-attach-chip" title={a.name}><b>{a.name}</b>
          <button type="button" aria-label={`去掉 ${a.name}`} onClick={() => setAttach(prev => prev.filter(x => x.assetId !== a.assetId))}>×</button></span>)}
      </div>}
      {cmdForm && <form className="ad-cmd" onSubmit={e => { e.preventDefault(); if (!missing.length) runForm(); }}>
        <header><b>{cmdForm.cmd.label}</b><small>{cmdForm.cmd.hint}</small></header>
        {Object.entries(cmdForm.cmd.params.properties).map(([k, p]) => {
          const req = cmdForm.cmd.params.required?.includes(k);
          const set = (v: string) => setCmdForm(f => f && { ...f, values: { ...f.values, [k]: v } });
          return <label key={k}><span>{p.title ?? p.description ?? k}{req ? ' *' : ''}</span>
            {p.enum ? <select value={cmdForm.values[k]} onChange={e => set(e.target.value)}>{p.enum.map(o => <option key={o} value={o}>{o}</option>)}</select>
              : <input type={p.type === 'number' || p.type === 'integer' ? 'number' : 'text'} value={cmdForm.values[k]} onChange={e => set(e.target.value)} placeholder={p.type === 'array' ? '多项用逗号隔开' : req ? '必填' : '可不填'} />}
          </label>;
        })}
        <div><button type="button" className="rh-btn" onClick={() => setCmdForm(null)}>取消</button>
          <button type="submit" className="rh-btn is-solid" disabled={missing.length > 0}>运行{cmdForm.cmd.costCny != null ? ` · 约¥${cmdForm.cmd.costCny}` : ''}</button></div>
      </form>}
      <form className="ad-input" onSubmit={submit}>
        <textarea ref={input} value={draft} onChange={e => handleChange(e.target.value)} placeholder={placeholder} rows={2}
          onKeyDown={handleKey} />
        {atQuery !== null && filteredAssets.length > 0 && <div className="ad-pop" role="listbox" aria-label="点名素材">
          {filteredAssets.slice(0, 8).map(a => <button key={a.id} type="button" role="option" aria-selected={false} onClick={() => pickAsset(a)}><b>{a.name}</b><small>{KIND_ZH[a.kind] ?? a.kind}</small></button>)}
        </div>}
        {slashQuery !== null && filteredCmds.length > 0 && <div className="ad-pop" role="listbox" aria-label="命令菜单">
          {filteredCmds.slice(0, 10).map(c => <button key={c.id} type="button" role="option" aria-selected={false} onClick={() => pickCommand(c)}><b>{c.label}</b><small>{c.hint}{c.costCny != null ? ` · 约¥${c.costCny}` : ''}</small></button>)}
        </div>}
        <div><span className="rh-micro ad-foot">{footnote ?? '@ 引用对象 · / 调用动作 · 写入需审批'}</span><button type="submit" className="rh-btn is-solid" disabled={!draft.trim()}>发送</button></div>
      </form>
    </aside>
  );
}

function Event({ e }: { e: DockEvent }) {
  if (e.kind === 'user') return <div className="ad-msg is-user rh-enter"><span className="ad-who">你</span><p>{e.text}</p><time className="rh-micro">{e.at}</time></div>;
  if (e.kind === 'agent') return <div className="ad-msg is-agent rh-enter"><span className="ad-who">AI</span><div className="ad-rich">{typeof e.text === 'string' ? <RichBlocks text={e.text} /> : e.text}</div><time className="rh-micro">{e.at}</time></div>;
  if (e.kind === 'think') return (
    <details className="ad-think rh-enter"><summary><span className="ad-tool-k">▸</span>思考<time className="rh-micro">点开看</time></summary><small>{e.text}</small></details>
  );
  if (e.kind === 'tool') return (
    <details className="ad-tool rh-enter" data-state={e.state}>
      <summary><span className="ad-tool-k">▸</span><code>{e.action}</code><span>{e.label}</span>
        <em>{e.state === 'running' ? '运行中' : e.state === 'failed' ? '失败' : `${((e.ms ?? 0) / 1000).toFixed(1)}s`}</em></summary>
      {e.detail && <small>{e.detail}</small>}
    </details>
  );
  if (e.kind === 'approval') return (
    <div className="ad-approval rh-approval rh-enter" data-state={e.state}>
      <span className="rh-micro">{e.state === 'pending' ? '待审批' : '审批'} · {RISK_LABEL[e.risk]}</span>
      <strong>{e.title}</strong>
      <ul>{e.effects.map(x => <li key={x}>{x}</li>)}</ul>
      <code className="rh-micro">{e.action}</code>
      {e.state === 'pending'
        ? <div className="ad-approval-act"><button className="rh-btn is-solid" onClick={e.onApprove}>批准</button><button className="rh-btn" onClick={e.onReject}>驳回</button></div>
        : <span className="ad-approval-done">{e.state === 'approved' ? '■ 已批准' : e.state === 'expired' ? '已过期' : '已驳回'}</span>}
    </div>
  );
  if (e.kind === 'context') return <div className="ad-ctxlog rh-enter" role="note">
    <span className="ad-ctxlog-k">一并告诉了助手</span>
    {e.viewing && <p><em>正在看</em>{e.viewing}</p>}
    {e.items.length > 0 && <ul>{e.items.map((x, i) => <li key={i}>{x}</li>)}</ul>}
    {e.board && <small className="ad-ctxlog-board">{e.board}</small>}
  </div>;
  if (e.kind === 'note') return <div className="ad-note rh-enter" role="note"><span>·</span>{e.text}<time className="rh-micro">{e.at}</time></div>;
  return <div className="ad-card rh-enter">{e.body}</div>;
}
