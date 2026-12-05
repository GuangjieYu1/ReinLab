// 42 · 第四面「公共资产库 · 跨项目共享」：左拆解、中公共库、右预览与编辑（design/prd/42-shared-vault-decompose.md）。
// 公共库按账号、不按档案；世界观没载入或载入失败也能用，只是不能「引用到当前档案」。
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Beat, Catalog, KimodoMotion, KimodoStatus, Rig, Sequence, Step, VaultAsset, VaultRef, VaultType } from '../../../../../packages/contracts/src/vault';
import type { AssetPick } from '../../AgentDock';
import BenchFrame from '../../BenchFrame';
import type { BenchProps } from '../../WorkbenchStudio';
import type { CreativeAdapter, CreativeError } from './adapter';
import VaultDecompose, { yuan } from './VaultDecompose';
import VaultGrid, { TYPE_ZH } from './VaultGrid';
import VaultPreview, { type Stage, type StepState } from './VaultPreview';
import KimodoEditor, { checkDraft, draftBody, SAMPLE_SEGMENTS, type KimodoDraft } from './KimodoEditor';
import { kimodoMotionOf } from './stage-assets';
import './vault.css';

export type Face = 'world' | 'novel' | 'video' | 'vault';

// 44 · 「带去使用」：钉入当前档案后切到目标面，挂芯片、填一句可改的起手草稿（design/prd/44-vault-cross-face-handoff.md）
export type CarryFace = 'world' | 'novel' | 'video';
export type Carry = { face: CarryFace; pick: AssetPick; draft: string };
const CARRY_FACES: [CarryFace, string][] = [['world', '世界观'], ['novel', '小说'], ['video', '视频导演']];
const CARRY_LINE: Record<VaultType, Record<CarryFace, string>> = {
  character: { world: '补一条与现有事件相符的人物设定。', novel: '把人物外观和举止写进当前场次。', video: '按人物外观设计出场镜头。' },
  scene: { world: '把场景布局整理成地点设定。', novel: '按场景布局描写人物所见。', video: '根据场景布局安排机位。' },
  motion: { world: '说明这个动作适合哪位人物及缘由。', novel: '将动作节奏写进当前段落。', video: '让本镜人物使用这个动作。' },
  camera: { world: '说明沿这条观察路线可见哪些地标。', novel: '按视点移动顺序写一段环境描写。', video: '在当前场次的镜头中使用这段运镜。' },
  performance: { world: '从表演细节提炼人物关系线索。', novel: '将分帧表里的表情变化写成一段戏。', video: '按分帧表安排表演节拍与切镜。' },
  model3d: { world: '建议这个物件在地点中的位置和用途。', novel: '描写人物与这个物件的互动。', video: '把这个模型放进当前地点的白模舞台。' },
};
const carryDraft = (a: Pick<VaultAsset, 'name' | 'type'>, f: CarryFace) => `请参考《${a.name}》，${CARRY_LINE[a.type][f]}`;
/** 切面条：快照没到时小说、视频锁住，世界观与公共库照常可进。 */
const facesOf = (ready: boolean) => [
  { id: 'world', label: '世界观', en: 'WORLD' },
  { id: 'novel', label: '小说', en: 'NOVEL', locked: !ready },
  { id: 'video', label: '视频', en: 'VIDEO', locked: !ready },
  { id: 'vault', label: '公共资产库', en: 'VAULT · 跨项目共享' },
];

// 新拆解资产的「新」角标：存 ID 清单，点开一次就去掉，刷新页面也还在。
const UNREAD = 'vault:unread-new';
const loadUnread = (): Set<string> => {
  try { const v = JSON.parse(localStorage.getItem(UNREAD) ?? '[]'); return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []); }
  catch { return new Set(); }
};
const saveUnread = (s: Set<string>) => { try { localStorage.setItem(UNREAD, JSON.stringify([...s])); } catch { /* 隐私模式写不了就算了 */ } };

export default function LiveVault({ adapter, canRef, worldTitle, onFace, onReferenced, onCarry, ...props }: BenchProps & {
  adapter: CreativeAdapter; canRef: boolean; worldTitle: string; onFace: (f: Face) => void;
  /** 刷新当前档案素材树；失败要抛错（带去使用据此停在 04 提示重试）。 */
  onReferenced: () => Promise<unknown>; onCarry: (c: Carry) => void;
}) {
  const vault = adapter.vault;
  const [selId, setSelId] = useState<string | null>(null), [version, setVersion] = useState(0);
  const [count, setCount] = useState<number | null>(null);
  const [unreadIds, setUnreadIds] = useState<Set<string>>(loadUnread);
  // 47：本机 Kimodo 状态（查看不加载模型）；「直接文生动作」时右栏换成生成面板
  const [kimodo, setKimodo] = useState<KimodoStatus | null>(null), [kimodoErr, setKimodoErr] = useState('');
  const [synth, setSynth] = useState(false);
  const loadKimodo = () => vault.kimodoStatus().then(st => { setKimodo(st); setKimodoErr(''); }, e => setKimodoErr((e as Error).message));
  useEffect(() => { void loadKimodo(); }, [vault]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { vault.vaultAssets().then(r => setCount(r.assets.length), () => setCount(null)); }, [vault, version]);
  const bump = () => setVersion(v => v + 1);
  const putUnread = (next: Set<string>) => { saveUnread(next); setUnreadIds(next); };
  const markNew = (ids: string[]) => { putUnread(new Set([...unreadIds, ...ids])); bump(); };
  // 打开即已读：选中资产的同时去掉它的角标。
  const openAsset = (id: string) => {
    setSelId(id); setSynth(false);
    if (unreadIds.has(id)) { const n = new Set(unreadIds); n.delete(id); putUnread(n); }
  };
  return <BenchFrame code="CRTV" section="004" file={props.file} reduced={props.reduced} chrome={props.chrome} face="vault" onFace={f => onFace(f as Face)}
    faces={facesOf(canRef)}
    strip={<>公共资产库 <i>·</i> 跨项目共享 <i>·</i> 在用 {count ?? '—'} 件</>}
    shutterLines={f => ['> open vault · account-wide', `> face · ${f.en.toLowerCase()}`, '> ready']}
    status={<><span><i className="en-sq" />公共资产库</span><span>当前档案《{worldTitle}》{canRef ? '' : '（未载入，暂不能引用）'}</span><span>真实数据</span></>}>
    <div className="cr rh cw vt">
      <VaultDecompose vault={vault} browser={adapter} onDone={markNew} />
      <VaultGrid vault={vault} selected={selId} version={version} unreadIds={unreadIds} onClearUnread={() => putUnread(new Set())} onOpen={openAsset} onCreated={id => { setSelId(id); setSynth(false); bump(); }}
        onSynth={() => { setSynth(true); void loadKimodo(); }} synthOn={synth} />
      {synth ? <KimodoCreate vault={vault} status={kimodo} statusErr={kimodoErr} onCancel={() => setSynth(false)} onCreated={id => { setSynth(false); setSelId(id); bump(); void loadKimodo(); }} />
        : <VaultDetail key={selId ?? 'none'} adapter={adapter} id={selId} canRef={canRef} kimodo={kimodo} kimodoErr={kimodoErr} onKimodo={loadKimodo} onChanged={bump} onReferenced={onReferenced} onCarry={onCarry} />}
    </div>
  </BenchFrame>;
}

let catalogCache: Promise<Catalog> | null = null;
const catalogOf = (adapter: CreativeAdapter) => (catalogCache ??= adapter.vault.mesh2motionCatalog().catch(e => { catalogCache = null; throw e; }));
const fileOf = (a: VaultAsset, path: string) => a.files.find(f => f.path === path)?.url ?? null;
type Shot = { key: string; label: string; url: string; raw: string | null };
/** 人物 / 场景画廊：三视图列首位，其后按 refs 顺序；路径对不上本资产文件的跳过。 */
function galleryOf(a: VaultAsset): Shot[] {
  const c = a.content;
  if (c.type !== 'character' && c.type !== 'scene') return [];
  const out: Shot[] = [];
  const turn = c.turnaroundPath ? fileOf(a, c.turnaroundPath) : null;
  if (turn) out.push({ key: c.turnaroundPath!, label: '标准三视图', url: turn, raw: null });
  for (const r of c.refs ?? []) {
    const url = fileOf(a, r.path);
    if (!url) continue;
    const raw = r.rawPath && r.rawPath !== r.path ? fileOf(a, r.rawPath) : null;
    const label = [r.view, r.yawDeg != null ? `${Math.round(r.yawDeg)}°` : '', r.framing ?? ''].filter(Boolean).join(' · ');
    out.push({ key: r.path, label, url, raw: raw && raw !== url ? raw : null });
  }
  return out;
}
const fmtFrame = (f: number) =>`F${f} · ${(f / 24).toFixed(2)}s`;
const sameTags = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** 47：Kimodo 合成错误的人话（503 本地能力不可用 / 502 合成失败 / 409 过期 / 422 参数）。 */
function kimodoError(e: unknown): Error {
  const x = e as CreativeError;
  if (x.code === 'KIMODO_UNAVAILABLE' || x.code === 'HTTP_503') return new Error(`本机 Kimodo 不可用：${x.message}。输入已保留，修好模型配置后可重试。`);
  if (x.code === 'HTTP_409' || x.code === 'REVISION_STALE' || x.code === 'CONFLICT') return new Error(`${x.message}。这条动作刚被别处重算过，重新打开它再改。`);
  return new Error(`${x.message}${/保留|重试/.test(x.message) ? '' : '。输入已保留，可直接重试。'}`);
}
const draftOf = (m: KimodoMotion): KimodoDraft => ({ segments: m.segments.map(s => ({ ...s })), skeleton: m.skeleton, seed: String(m.seed), transition: m.segments.length > 1 ? String(m.transitionFrames) : '' });
const sameDraft = (a: KimodoDraft, m: KimodoMotion) => JSON.stringify(draftBody(a)) === JSON.stringify(draftBody(draftOf(m)));
const kimodoLine = (m: KimodoMotion) => `${m.frames} 帧 · ${(m.frames / (m.fps || 30)).toFixed(2)}s · seed ${m.seed} · 过渡 ${m.transitionFrames} 帧 · 步数 ${m.steps}`;

/** 47 · 直接文生动作：同一分段编辑器 + 名称，成功后直接打开新资产。 */
function KimodoCreate({ vault, status, statusErr, onCancel, onCreated }: { vault: CreativeAdapter['vault']; status: KimodoStatus | null; statusErr: string; onCancel: () => void; onCreated: (id: string) => void }) {
  const [name, setName] = useState('');
  const [draft, setDraft] = useState<KimodoDraft>(() => ({ segments: SAMPLE_SEGMENTS.map(s => ({ ...s })), skeleton: status?.availableSkeletons.includes('soma') === false && status.availableSkeletons.includes('g1') ? 'g1' : 'soma', seed: '', transition: '' }));
  const [busy, setBusy] = useState(false), [err, setErr] = useState('');
  const started = useRef(0), [sec, setSec] = useState(0);
  useEffect(() => { if (!busy) return; const t = window.setInterval(() => setSec((performance.now() - started.current) / 1000), 200); return () => clearInterval(t); }, [busy]);
  const problem = checkDraft(draft) || (!name.trim() ? '给这条动作起个名字。' : '') || (status && !status.availableSkeletons.includes(draft.skeleton) ? '所选骨架本机不可用。' : '');
  const go = async () => {
    if (busy || problem) return;
    setBusy(true); setErr(''); started.current = performance.now(); setSec(0);
    try { const a = await vault.synthesizeKimodoMotion({ name: name.trim(), ...draftBody(draft) }); onCreated(a.id); }
    catch (e) { setErr(kimodoError(e).message); }
    finally { setBusy(false); }
  };
  return <aside className="ad vt-right">
    <header className="vt-head"><b>直接文生动作</b><small>KIMODO · 本机 M5 · 不计 API 费</small></header>
    <div className="vt-scroll">
      <label className="vt-field">名称<input value={name} maxLength={80} disabled={busy} onChange={e => setName(e.target.value)} placeholder="如「两步回头」" /></label>
      <KimodoEditor draft={draft} status={status} statusErr={statusErr} disabled={busy} onChange={setDraft} />
      <small className="vt-note">参考：常驻热机时 5 秒双段约 6.4 秒；冷启动、排队、换骨架另计。</small>
      {problem && !busy && <small className="vt-note">{problem}</small>}
      {busy && <div className="vt-progress" role="status"><i className="vt-indef" /><span>本机合成中 · {sec.toFixed(1)}s</span></div>}
      {err && <div className="vt-alert" role="alert">{err}</div>}
    </div>
    <footer className="vt-foot">
      <button className="rh-btn is-solid" disabled={busy || !!problem} onClick={() => void go()}>{busy ? '本机合成中…' : '生成动作'}</button>
      <button className="rh-btn" disabled={busy} onClick={onCancel}>取消</button>
    </footer>
  </aside>;
}

function VaultDetail({ adapter, id, canRef, kimodo, kimodoErr, onKimodo, onChanged, onReferenced, onCarry }: { adapter: CreativeAdapter; id: string | null; canRef: boolean; kimodo: KimodoStatus | null; kimodoErr: string; onKimodo: () => void; onChanged: () => void; onReferenced: () => Promise<unknown>; onCarry: (c: Carry) => void }) {
  const vault = adapter.vault;
  // 带去使用：钉入成功但素材树没刷新出来时记下这次引用，重试只刷新、不重复钉入
  const [pinned, setPinned] = useState<{ ref: VaultRef; face: CarryFace } | null>(null), carrying = useRef(false);
  const [asset, setAsset] = useState<VaultAsset | null>(null), [err, setErr] = useState(''), [note, setNote] = useState('');
  const [busy, setBusy] = useState(''), [blocked, setBlocked] = useState<VaultRef[] | null>(null);
  const [name, setName] = useState(''), [tags, setTags] = useState(''), [prompt, setPrompt] = useState('');
  const [catalog, setCatalog] = useState<Catalog | null>(null), [seq, setSeq] = useState<Sequence | null>(null);
  const [playing, setPlaying] = useState(true), [step, setStep] = useState<StepState | null>(null);
  const [beat, setBeat] = useState(0), [schedule, setSchedule] = useState('');
  const [view, setView] = useState(0), [turnLimit, setTurnLimit] = useState('0.5');
  const [kDraft, setKDraft] = useState<KimodoDraft | null>(null), [seekTo, setSeekTo] = useState<number | null>(null);
  const synthStart = useRef(0), [synthSec, setSynthSec] = useState(0);

  const adopt = (a: VaultAsset) => {
    setAsset(a); setName(a.name); setTags(a.tags.join('，')); setPrompt(a.prompt);
    if (a.content.type === 'motion' && a.content.motion.engine === 'mesh2motion') setSeq(a.content.motion);
    if (a.content.type === 'motion' && a.content.motion.engine === 'kimodo') setKDraft(draftOf(a.content.motion));
    if (a.content.type === 'performance') setSchedule(a.content.frameSchedule);
  };
  useEffect(() => {
    if (!id) return;
    let off = false;
    vault.vaultAsset(id).then(a => { if (!off) adopt(a); }, e => { if (!off) setErr((e as Error).message); });
    return () => { off = true; };
  }, [vault, id]); // eslint-disable-line react-hooks/exhaustive-deps
  const isMesh = asset?.content.type === 'motion' && asset.content.motion.engine === 'mesh2motion';
  useEffect(() => { if (isMesh) catalogOf(adapter).then(setCatalog, e => setErr(`Mesh2Motion 目录没取到：${(e as Error).message}`)); }, [adapter, isMesh]);

  // 预览内容：编排每次改动都实时重建（预览用编辑中的 seq，保存前也能看效果）
  const stage = useMemo<Stage | null>(() => {
    if (!asset) return null;
    const c = asset.content;
    if (c.type === 'model3d') { const url = fileOf(asset, c.entryPath); return url ? { kind: 'model', url } : null; }
    if (c.type === 'camera') return { kind: 'camera', keys: c.keys };
    if (c.type === 'motion' && c.motion.engine === 'mesh2motion') return seq && catalog && seq.steps.length ? { kind: 'sequence', seq, catalog } : null;
    // 47：Kimodo 预览用已保存的 GLB（URL 带修订目录，重算后换新文件）
    if (c.type === 'motion' && c.motion.engine === 'kimodo') { const m = kimodoMotionOf(asset); return m ? { kind: 'kimodo', motion: m, segments: c.motion.segments } : null; }
    if (c.type === 'motion' && 'poses' in c.motion) return { kind: 'poses', poses: c.motion.poses };
    return null;
  }, [asset, seq, catalog]);

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label); setErr(''); setNote('');
    try { await fn(); } catch (e) { setErr((e as Error).message); } finally { setBusy(''); }
  };
  if (!id) return <aside className="ad vt-right"><div className="cw-blank"><p>点中间的卡片看预览和详情。</p></div></aside>;
  if (!asset) return <aside className="ad vt-right"><div className="cw-blank"><p>{err || '载入中…'}</p></div></aside>;

  const deleted = asset.status === 'deleted';
  const tagList = [...new Set(tags.split(/[,，\s]+/).map(t => t.trim()).filter(Boolean))].slice(0, 16);
  const dirty = name.trim() !== asset.name || !sameTags(tagList, asset.tags) || prompt !== asset.prompt;
  const save = () => run('save', async () => {
    const patch = { ...(name.trim() !== asset.name ? { name: name.trim() } : {}), ...(!sameTags(tagList, asset.tags) ? { tags: tagList } : {}), ...(prompt !== asset.prompt ? { prompt } : {}) };
    adopt(await vault.vaultPatch(asset.id, patch)); onChanged(); setNote('已保存。');
  });
  const refer = () => run('ref', async () => {
    const r = await vault.vaultRefToDossier(adapter.dossierId, asset.id);
    setNote(`已引用到当前档案（素材 ${r.label}）。在世界观面「素材」里可看当时的版本。`);
    void onReferenced().catch(() => {});
    adopt(await vault.vaultAsset(asset.id));
  });
  // 带去使用：锁住 → 钉入（失败留在 04）→ 刷新素材树（失败提示重试，复用这次引用）→ 交给 LiveWorld 切面
  const carry = (face: CarryFace) => {
    if (carrying.current) return;
    carrying.current = true;
    void run(`carry:${face}`, async () => {
      const ref = pinned?.ref.dossierId === adapter.dossierId ? pinned.ref : await vault.vaultRefToDossier(adapter.dossierId, asset.id);
      setPinned({ ref, face });
      try { await onReferenced(); }
      catch (e) { throw new Error(`已引用，但当前档案的素材没刷新出来：${(e as Error).message}`); }
      setPinned(null);
      onCarry({ face, pick: { assetId: ref.assetId, versionId: ref.versionId, name: asset.name }, draft: carryDraft(asset, face) });
    }).finally(() => { carrying.current = false; });
  };
  const carryOff = !canRef ? '当前档案的世界观还没载入' : deleted ? '先恢复公共资产' : '';
  const remove = () => run('del', async () => {
    setBlocked(null);
    try { await vault.vaultDelete(asset.id); }
    catch (e) {
      if ((e as CreativeError).code === 'ASSET_IN_USE') { setBlocked(((e as CreativeError).detail?.details?.refs ?? []) as VaultRef[]); return; }
      throw e;
    }
    adopt(await vault.vaultAsset(asset.id)); onChanged(); setNote('已移到回收站，可随时恢复。');
  });
  const restore = () => run('restore', async () => { adopt(await vault.vaultRestore(asset.id)); onChanged(); setNote('已恢复。'); });
  const compile = () => run('compile', async () => {
    if (!seq) return;
    try { adopt(await vault.mesh2motionCompile({ assetId: asset.id, input: seq })); onChanged(); setNote('编排已编译保存。'); }
    catch (e) { if ((e as CreativeError).code === 'COMPILE_INVALID') throw new Error(`编排没通过校验，已保留旧编排：${(e as Error).message}`); throw e; }
  });

  const kim = asset.content.type === 'motion' && asset.content.motion.engine === 'kimodo' ? asset.content.motion : null;
  const kProblem = kDraft ? checkDraft(kDraft) || (kimodo && !kimodo.availableSkeletons.includes(kDraft.skeleton) ? '所选骨架本机不可用。' : '') : '';
  const resynth = () => {
    if (!kim || !kDraft || busy) return;
    synthStart.current = performance.now(); setSynthSec(0);
    const tick = window.setInterval(() => setSynthSec((performance.now() - synthStart.current) / 1000), 200);
    void run('resynth', async () => {
      try {
        const a = await vault.resynthesizeKimodoMotion(asset.id, draftBody(kDraft));
        adopt(a); setSeekTo(null); setPlaying(true); onChanged();
        const m = a.content.type === 'motion' && a.content.motion.engine === 'kimodo' ? a.content.motion : null;
        setNote(`已重新合成${m ? ` · ${kimodoLine(m)}` : ''} · 本机用时 ${((performance.now() - synthStart.current) / 1000).toFixed(1)}s。`);
      } catch (e) { throw kimodoError(e); }
      finally { clearInterval(tick); onKimodo(); }
    });
  };

  const c = asset.content;
  const shots = galleryOf(asset);
  const turnMax = Number(turnLimit);
  const canTurn = c.type === 'character' && !deleted && (shots.length > 0 || !!asset.thumbUrl);
  const turnaround = () => run('turn', async () => {
    try {
      const res = await vault.vaultTurnaround(asset.id, turnMax);
      adopt(res.asset); onChanged(); setView(0);
      setNote(`标准三视图已生成，本次费用 ${yuan(res.cost)}。`);
    } catch (e) {
      const x = e as CreativeError, d = x.detail?.details ?? {};
      if (x.code === 'BUDGET_EXCEEDED') throw new Error(`超出预算，没有出图：估计最高 ¥${d.estimatedCny?.toFixed(4) ?? '—'}，上限 ¥${d.maxCostCny?.toFixed(2) ?? '—'}，账户剩余 ¥${d.availableCny?.toFixed(4) ?? '—'}。`);
      if (x.code === 'IMAGE_UNAVAILABLE') throw new Error('出图服务不可用（本机没配 Seedream key），没有发起调用。');
      throw e;
    }
  });
  return <aside className="ad vt-right">
    <header className="vt-head"><b>{asset.name}</b><small>{TYPE_ZH[asset.type]} · {deleted ? '回收站' : '在用'} · 更新 {new Date(asset.updatedAt).toLocaleString()}</small></header>
    <div className="vt-scroll">
      {stage && <div className="vt-stage-wrap">
        <VaultPreview stage={stage} playing={playing} seekTo={seekTo} onStep={setStep} onError={setErr} />
        <div className="vt-stage-bar"><button className="rh-btn" onClick={() => { setPlaying(p => !p); setSeekTo(null); }}>{playing ? '暂停' : '播放'}</button>
          {step && seq && !kim && <span className="vt-note">第 {step.index + 1} 段 · {seq.steps[step.index]?.label} · {step.t.toFixed(1)}/{step.total.toFixed(1)}s</span>}
          {kim && <input className="vt-scrub" type="range" min="0" max="1" step="0.001" aria-label="动作进度" value={step ? Math.min(1, step.t / Math.max(.001, step.total)) : 0}
            onChange={e => { setPlaying(false); setSeekTo(Number(e.target.value)); }} />}
          {kim && step && <span className="vt-note vt-mono">{kim.segments[step.index]?.labelZh ?? ''} · {step.t.toFixed(2)}/{step.total.toFixed(2)}s</span>}</div>
      </div>}
      {(c.type === 'character' || c.type === 'scene') && (shots.length
        ? <RefGallery key={shots.map(s => s.key).join('|')} shots={shots} at={Math.min(view, shots.length - 1)} onAt={setView} name={asset.name} />
        : asset.thumbUrl && <img className="vt-hero" src={asset.thumbUrl} alt="" />)}
      {canTurn && <div className="vt-turn">
        <label>预算上限（元）<input type="number" min="0" step="0.1" value={turnLimit} onChange={e => setTurnLimit(e.target.value)} /></label>
        <button className="rh-btn is-solid" disabled={!!busy || !Number.isFinite(turnMax) || turnMax < 0} onClick={() => void turnaround()}>
          {busy === 'turn' ? '出图中…' : c.type === 'character' && c.turnaroundPath ? '重新生成三视图' : '生成标准三视图（Seedream）'}</button>
      </div>}
      {c.type === 'motion' && (c.subject || c.framingNote) && <small className="vt-note vt-meta">{[c.subject && `归属角色：${c.subject}`, c.framingNote && `景别：${c.framingNote}`].filter(Boolean).join(' · ')}</small>}
      {c.type === 'model3d' && !stage && <div className="vt-alert">入口文件 {c.entryPath} 不在资产文件里，没法预览。</div>}
      {c.type === 'camera' && <small className="vt-note">{c.keys.length} 个关键帧 · {fmtFrame(c.keys[0].frame)} → {fmtFrame(c.keys[c.keys.length - 1].frame)}</small>}
      {c.type === 'motion' && c.motion.engine === 'kalidokit' && <small className="vt-note">实测骨骼 {c.motion.poses.length} 帧（MediaPipe Heavy + Kalidokit）</small>}
      {kim && !stage && <div className="vt-alert">动作文件 {kim.entryPath} 不在资产文件里，没法预览。重新合成可补回。</div>}
      {kim && <small className="vt-note vt-mono">Kimodo · {kim.skeleton === 'g1' ? 'Unitree G1' : 'SOMA'} · {kimodoLine(kim)}</small>}
      {kim && kDraft && <KimodoEditor draft={kDraft} status={kimodo} statusErr={kimodoErr} active={step?.index ?? -1} disabled={deleted || busy === 'resynth'} onChange={setKDraft} />}
      {kim && kDraft && <div className="cw-row">
        <button className="rh-btn is-solid" disabled={deleted || !!busy || !!kProblem} title={kProblem} onClick={resynth}>{busy === 'resynth' ? `本机合成中… ${synthSec.toFixed(1)}s` : '重新合成'}</button>
        <button className="rh-btn" disabled={!!busy || sameDraft(kDraft, kim)} onClick={() => setKDraft(draftOf(kim))}>撤回未合成的修改</button>
        {kProblem && busy !== 'resynth' && <small className="vt-note">{kProblem}</small>}
      </div>}
      {isMesh && seq && <SequenceEditor seq={seq} catalog={catalog} active={step?.index ?? -1} onChange={setSeq} />}
      {isMesh && seq && <div className="cw-row"><button className="rh-btn is-solid" disabled={deleted || !!busy || !seq.steps.length} onClick={() => void compile()}>{busy === 'compile' ? '编译中…' : '编译并保存'}</button>
        {c.type === 'motion' && c.motion.engine === 'mesh2motion' && <button className="rh-btn" disabled={!!busy} onClick={() => setSeq(c.motion as Sequence)}>撤回未保存的编排</button>}</div>}
      {c.type === 'performance' && <Performance asset={asset} beats={c.beats} beat={beat} onBeat={setBeat} schedule={schedule} onSchedule={setSchedule} saved={c.frameSchedule} />}

      <section className="vt-sec">
        <span className="rh-micro">名称 · 标签 · Prompt</span>
        <label className="vt-field">名称<input value={name} maxLength={80} disabled={deleted} onChange={e => setName(e.target.value)} /></label>
        <label className="vt-field">标签（逗号或空格分隔）<input value={tags} disabled={deleted} onChange={e => setTags(e.target.value)} /></label>
        <label className="vt-field">{c.type === 'performance' ? '完整 Prompt' : 'Prompt'}<textarea rows={c.type === 'performance' ? 8 : 6} value={prompt} maxLength={20000} disabled={deleted} onChange={e => setPrompt(e.target.value)} /></label>
      </section>
      {err && <div className="vt-alert" role="alert">{err}</div>}
      {note && <div className="vt-ok" role="status">{note}</div>}
      {blocked && <div className="vt-alert" role="alert"><b>还有档案在引用它，删不了</b>
        <ul className="vt-refs">{blocked.map(r => <li key={`${r.dossierId}:${r.assetId}`}>档案 {r.dossierId.slice(0, 8)} · 素材「{r.label}」</li>)}</ul>
        <small>先在这些档案的「素材」里回收引用素材，再回来删除。</small></div>}
      {asset.refs.length > 0 && !blocked && <small className="vt-note">被 {asset.refs.length} 个档案素材引用</small>}
    </div>
    <footer className="vt-foot">
      {deleted ? <button className="rh-btn is-solid" disabled={!!busy} onClick={() => void restore()}>从回收站恢复</button> : <>
        <button className="rh-btn is-solid" disabled={!!busy || !dirty || !name.trim()} onClick={() => void save()}>{busy === 'save' ? '保存中…' : '保存'}</button>
        <button className="rh-btn" disabled={!!busy || !canRef} title={canRef ? '' : '当前档案的世界观还没载入'} onClick={() => void refer()}>引用到当前档案</button>
        <button className="rh-btn vt-danger" disabled={!!busy} onClick={() => void remove()}>删除</button>
      </>}
      <div className="vt-carry" role="group" aria-label="带去使用">
        <span className="rh-micro">带去使用</span>
        {pinned && !busy ? <button className="rh-btn is-solid" onClick={() => carry(pinned.face)}>已引用，重试刷新</button>
          : CARRY_FACES.map(([f, label]) => <button key={f} className="rh-btn" disabled={!!busy || !!carryOff} title={carryOff || `钉入当前档案，到${label}挂上它、填一句起手草稿（不会自动发送）`} onClick={() => carry(f)}>
            {busy === `carry:${f}` ? '引用中…' : `→ ${label}`}</button>)}
        {carryOff && <small className="vt-note">{carryOff}</small>}
      </div>
    </footer>
  </aside>;
}

/** 参考图画廊：大图（棋盘格底看透明边缘）+ 横向缩略图条；有原裁剪时可切换净抠 / 原图，按当前图单张下载。 */
function RefGallery({ shots, at, onAt, name }: { shots: Shot[]; at: number; onAt: (i: number) => void; name: string }) {
  const [raw, setRaw] = useState(false);
  const s = shots[at];
  const url = raw && s.raw ? s.raw : s.url;
  const file = `${name}-${s.label}${raw && s.raw ? '-原图' : ''}`.replace(/[\\/:*?"<>|\s·°]+/g, '_') + (url.split('?')[0].match(/\.\w+$/)?.[0] ?? '.png');
  return <div className="vt-gallery">
    <a className="vt-gal-big" href={url} target="_blank" rel="noreferrer"><img src={url} alt={s.label} /></a>
    <div className="vt-gal-bar">
      <small className="vt-note">{s.label}{raw && s.raw ? ' · 原图' : ''}</small>
      {s.raw && <button className="cw-link" onClick={() => setRaw(r => !r)}>{raw ? '切净抠' : '切原图'}</button>}
      <a className="cw-link" href={url} download={file}>下载当前图</a>
    </div>
    {shots.length > 1 && <div className="vt-gal-strip" role="tablist">{shots.map((x, i) => <button key={x.key} role="tab" aria-selected={i === at} onClick={() => { onAt(i); setRaw(false); }}>
      <img src={x.url} alt="" /><small>{x.label}</small></button>)}</div>}
  </div>;
}

/** Mesh2Motion 编排：改段序、增删段、改时长/融合/速度；融合不得超过相邻片段时长（服务端同样校验）。 */
function SequenceEditor({ seq, catalog, active, onChange }: { seq: Sequence; catalog: Catalog | null; active: number; onChange: (s: Sequence) => void }) {
  const clips = catalog?.rigs.find(r => r.rig === seq.rig)?.clips ?? [];
  const [add, setAdd] = useState('');
  const set = (i: number, patch: Partial<Step>) => onChange({ ...seq, steps: seq.steps.map((s, k) => k === i ? { ...s, ...patch } : s) });
  const move = (i: number, d: -1 | 1) => { const s = [...seq.steps]; [s[i], s[i + d]] = [s[i + d], s[i]]; onChange({ ...seq, steps: s }); };
  const num = (v: string, lo: number, hi: number, fallback: number) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback; };
  const append = () => { const c = clips.find(x => x.slug === add); if (!c) return; onChange({ ...seq, steps: [...seq.steps, { slug: c.slug, durationSec: Math.max(.5, Math.min(60, c.durationSec || 2)), blendSec: .3, speed: 1, label: c.slug }] }); setAdd(''); };
  return <section className="vt-sec">
    <span className="rh-micro">Mesh2Motion CC0 编排 · {seq.steps.length} 段</span>
    <label className="vt-field">骨架<select value={seq.rig} onChange={e => onChange({ ...seq, rig: e.target.value as Rig, steps: [] })}>{(catalog?.rigs ?? [{ rig: seq.rig }]).map(r => <option key={r.rig} value={r.rig}>{r.rig === 'human' ? '人形 human' : '龙形 dragon'}</option>)}</select></label>
    <div className="vt-steps">
      {seq.steps.map((s, i) => <div key={i} className="vt-step" data-active={i === active || undefined}>
        <div className="vt-step-head"><b>{String(i + 1).padStart(2, '0')}</b>
          <select aria-label="动作" value={s.slug} onChange={e => set(i, { slug: e.target.value })}>{!clips.some(c => c.slug === s.slug) && <option value={s.slug}>{s.slug}（目录里没有）</option>}{clips.map(c => <option key={c.slug} value={c.slug}>{c.slug}</option>)}</select>
          <button className="rh-btn" disabled={i === 0} onClick={() => move(i, -1)} aria-label="上移">↑</button>
          <button className="rh-btn" disabled={i === seq.steps.length - 1} onClick={() => move(i, 1)} aria-label="下移">↓</button>
          <button className="rh-btn" onClick={() => onChange({ ...seq, steps: seq.steps.filter((_, k) => k !== i) })} aria-label="删除这段">×</button></div>
        <div className="vt-step-nums">
          <label>标签<input value={s.label} maxLength={80} onChange={e => set(i, { label: e.target.value })} /></label>
          <label>时长 s<input type="number" min="0.1" max="60" step="0.1" value={s.durationSec} onChange={e => set(i, { durationSec: num(e.target.value, .1, 60, s.durationSec) })} /></label>
          <label>融合 s<input type="number" min="0" max={s.durationSec} step="0.05" value={s.blendSec} onChange={e => set(i, { blendSec: num(e.target.value, 0, s.durationSec, s.blendSec) })} /></label>
          <label>速度<input type="number" min="0.1" max="4" step="0.1" value={s.speed} onChange={e => set(i, { speed: num(e.target.value, .1, 4, s.speed) })} /></label>
        </div>
      </div>)}
    </div>
    <div className="cw-row"><select aria-label="追加动作" value={add} onChange={e => setAdd(e.target.value)}><option value="">追加一段…</option>{clips.map(c => <option key={c.slug} value={c.slug}>{c.slug}{c.loop ? ' · 循环' : ''}</option>)}</select>
      <button className="rh-btn" disabled={!add || seq.steps.length >= 32} onClick={append}>＋ 追加</button></div>
    {!catalog && <small className="vt-note">目录载入中…</small>}
  </section>;
}

/** 表演：24fps 节拍条，点选切帧图与五维描述；帧表可编辑后复制使用。 */
function Performance({ asset, beats, beat, onBeat, schedule, onSchedule, saved }: { asset: VaultAsset; beats: Beat[]; beat: number; onBeat: (i: number) => void; schedule: string; onSchedule: (s: string) => void; saved: string }) {
  const b = beats[Math.min(beat, beats.length - 1)];
  const end = Math.max(1, ...beats.map(x => x.endFrame + 1));
  const img = b ? fileOf(asset, b.imagePath) : null;
  const [copied, setCopied] = useState(false);
  return <section className="vt-sec">
    <span className="rh-micro">表演节拍 · 24fps · {beats.length} 拍</span>
    <div className="vt-beats" role="tablist">{beats.map((x, i) => <button key={i} role="tab" aria-selected={i === beat} style={{ flexGrow: Math.max(1, x.endFrame - x.startFrame + 1) / end * 100 }} onClick={() => onBeat(i)}><b>{i + 1}</b><small>F{x.startFrame}–{x.endFrame}</small></button>)}</div>
    {b && <>
      {img ? <img className="vt-hero" src={img} alt={`第 ${beat + 1} 拍帧图`} /> : <div className="vt-alert">这一拍的帧图 {b.imagePath} 不在资产文件里。</div>}
      <small className="vt-note">{fmtFrame(b.startFrame)} → {fmtFrame(b.endFrame)}</small>
      <dl className="vt-dl vt-five">
        <dt>肢体动作</dt><dd>{b.bodyAction || '—'}</dd>
        <dt>面部肌肉</dt><dd>{b.facialMuscleCue || '—'}</dd>
        <dt>视线</dt><dd>{b.gaze || '—'}</dd>
        <dt>环境交互</dt><dd>{b.envInteraction || '—'}</dd>
        <dt>动机</dt><dd>{b.motivation || '—'}</dd>
        <dt>本拍 Prompt</dt><dd>{b.beatPrompt || '—'}</dd>
      </dl>
    </>}
    <label className="vt-field">Deforum 帧表（frameSchedule）<textarea className="vt-mono" rows={6} value={schedule} onChange={e => { onSchedule(e.target.value); setCopied(false); }} /></label>
    <div className="cw-row">
      <button className="rh-btn" onClick={() => void navigator.clipboard.writeText(schedule).then(() => setCopied(true))}>{copied ? '已复制' : '复制帧表'}</button>
      {schedule !== saved && <button className="rh-btn" onClick={() => onSchedule(saved)}>还原</button>}
    </div>
    <small className="vt-note">帧表随拆解结果保存；这里的修改用于复制到下游工具，不会写回公共库。</small>
  </section>;
}
