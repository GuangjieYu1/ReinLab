// 48 · 创作台统一外壳：左活画布（世界 / 正文 / 分镜 / 素材）+ 右常驻解语花（design/prd/48-creative-companion-shell.md §4）。
// 一个 BenchFrame；去过的面保活（切面不丢正文、不断舞台），右栏对话始终是同一个组件实例。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CanvasFocus, CreativeDirectorCommandEvent, CreativeFace, Entity, WorldSnapshot, AutonomyState, PaidApproval } from '../../../../../packages/contracts/src/creative';
import type { KernelCommand } from '../../../../../packages/contracts/src/asset';
import type { VaultSummary } from '../../../../../packages/contracts/src/vault';
import BenchFrame from '../../BenchFrame';
import type { BenchProps } from '../../WorkbenchStudio';
import { KIND_ZH as KIND_ZH_DOCK, type AssetAt, type AtOption, type DockHandoff } from '../../AgentDock';
import { PhotoRef } from '../../richText';
import { fileUrl } from './PersonLook';
import type { CompanionCanvas, CreativeAdapter, CreativeStreamEvent } from './adapter';
import type { CanvasTarget, FocusPatch } from './embed';
import LiveWorld from './LiveWorld';
import LiveNovel from './LiveNovel';
import LiveVideo from './LiveVideo';
import LiveVault, { type Carry } from './LiveVault';
import { CreativeAssistant } from './NovelPanels';
import { TYPE_ZH } from './VaultGrid';

const FACES: { id: CreativeFace; label: string; en: string }[] = [
  { id: 'world', label: '世界', en: 'WORLD' }, { id: 'novel', label: '正文', en: 'NOVEL' },
  { id: 'video', label: '分镜', en: 'STORYBOARD' }, { id: 'vault', label: '素材', en: 'VAULT' },
];
const FACE_ZH: Record<CreativeFace, string> = { world: '世界', novel: '正文', video: '分镜', vault: '素材' };
// 切档案（外层按档案重挂）时沿用作者正在用的面
const FACE_KEY = 'creative-shell:face';
const savedFace = (): CreativeFace => { try { const f = localStorage.getItem(FACE_KEY); return FACES.some(x => x.id === f) ? f as CreativeFace : 'world'; } catch { return 'world'; } };

/**
 * 各面和外壳都要订世界流：共用一条 SSE（浏览器同域连接数有限）。
 * 新订阅的游标比流已推到的位置早，就从它重开一次；每个订阅按自己的 seq 去重。
 */
function shareStream(adapter: CreativeAdapter): CreativeAdapter {
  type Sub = { after: number; on: (e: CreativeStreamEvent) => void; onGap: () => void };
  const subs = new Set<Sub>();
  let stop: (() => void) | null = null, last = Infinity;
  const start = (after: number) => {
    stop?.(); last = after;
    stop = adapter.subscribe(after, ev => { last = Math.max(last, ev.seq); subs.forEach(s => { if (ev.seq > s.after) { s.after = ev.seq; s.on(ev); } }); }, () => subs.forEach(s => s.onGap()));
  };
  return {
    ...adapter,
    subscribe(after, on, onGap) {
      const sub: Sub = { after, on, onGap }; subs.add(sub);
      if (!stop || after < last) start(after);
      return () => { subs.delete(sub); if (!subs.size) { stop?.(); stop = null; last = Infinity; } };
    },
  };
}

export default function CreativeCompanionShell({ adapter: raw, file, reduced, chrome, dossier }: BenchProps & { adapter: CreativeAdapter }) {
  const adapter = useMemo(() => shareStream(raw), [raw]);
  const [face, setFaceRaw] = useState<CreativeFace>(savedFace);
  const [seen, setSeen] = useState<Set<CreativeFace>>(() => new Set([face]));
  const setFace = useCallback((f: CreativeFace) => {
    setFaceRaw(f); setSeen(s => s.has(f) ? s : new Set([...s, f]));
    try { localStorage.setItem(FACE_KEY, f); } catch { /* 隐私模式 */ }
  }, []);
  // 保活的面从隐藏变可见：地图 / 3D 视口按窗口尺寸重算
  useEffect(() => { const id = requestAnimationFrame(() => window.dispatchEvent(new Event('resize'))); return () => cancelAnimationFrame(id); }, [face]);

  // 正文、分镜要世界观快照起步（游标 + 实体）；世界面自己取
  const [snap, setSnap] = useState<WorldSnapshot | null>(null), [snapErr, setSnapErr] = useState('');
  const loadSnap = useCallback(() => adapter.load().then(s => { setSnap(s); setSnapErr(''); return s; }, e => { setSnapErr((e as Error).message); return null; }), [adapter]);
  useEffect(() => { void loadSnap(); }, [loadSnap]);
  const snapRef = useRef(snap); snapRef.current = snap;

  // ── 画布联动 ──
  const [target, setTarget] = useState<CanvasTarget | null>(null);
  // 50：解语花发起批量 3D 预演录制时，由外壳缓存并切到 03 分镜交给 LiveVideo 执行（哪怕 03 尚未挂载也不会丢指令）
  const [dirCmd, setDirCmd] = useState<CreativeDirectorCommandEvent | null>(null);
  const nonce = useRef(0);
  // 50：程序化切面（解语花 focus_canvas）不放橙条快门幕布，免得幕布盖住右侧解语花；一次性标记，用完即清
  const skipShutter = useRef(false);
  const faceRef = useRef(face); faceRef.current = face;
  // 50：从 02 正文点实体跳到 01 世界时记下来源，给一枚「← 回到正文」的返回胶囊
  const [returnTo, setReturnTo] = useState<{ workId: string | null; sceneId: string | null; label: string } | null>(null);
  const [toast, setToast] = useState<{ text: string; n: number } | null>(null);
  useEffect(() => { if (!toast) return; const t = window.setTimeout(() => setToast(x => x?.n === toast.n ? null : x), 2600); return () => window.clearTimeout(t); }, [toast]);
  const [tick, setTick] = useState(0);
  const bump = useCallback(() => setTick(n => n + 1), []);
  const go = useCallback((f: CanvasFocus, programmaticSwitch = false) => {
    // 只有真的换面才会触发快门；同面重复聚焦不能把标记留给下一次手动切面
    skipShutter.current = programmaticSwitch && f.face !== faceRef.current;
    setFace(f.face); setTarget({ ...f, nonce: ++nonce.current });
  }, [setFace]);
  const shutterPolicy = useCallback(() => { const skip = skipShutter.current; skipShutter.current = false; return !skip; }, []);
  const cursor = snap?.cursor;
  useEffect(() => {
    if (cursor == null) return;
    return adapter.subscribe(cursor, ev => {
      if (ev.type === 'creative.director_cmd') {
        const cmd = ev.data;
        setDirCmd(cmd);
        go({ face: 'video', workId: cmd.workId, sceneId: cmd.sceneId, shotId: cmd.shotIds[0] ?? null }, true);
        setToast({ text: `解语花正在自动录制本场 ${cmd.shotIds.length} 镜 3D 预演…`, n: ev.seq });
        return;
      }
      if (ev.type !== 'creative.canvas') return;
      const d = ev.data;
      if (!FACES.some(x => x.id === d.face)) return;
      go(d, true);
      const name = (id?: string | null) => id ? snapRef.current?.entities.find((e: Entity) => e.id === id)?.name : undefined;
      const what = d.reason || name(d.entityId) || name(d.placeId) || '';
      setToast({ text: `解语花刚切到${FACE_ZH[d.face]}${what ? ` · ${what}` : ''}`, n: ev.seq });
    }, () => void loadSnap());
  }, [adapter, cursor != null, go]); // eslint-disable-line react-hooks/exhaustive-deps

  // 作者在各面点中的对象：按面记，发消息时带当前面的那份
  const [focus, setFocus] = useState<Partial<Record<CreativeFace, FocusPatch>>>({});
  const onFocus = useMemo(() => Object.fromEntries(FACES.map(({ id }) => [id, (p: FocusPatch) => setFocus(m => {
    const cur = m[id] ?? {}, next = { ...cur, ...p };
    return (Object.keys(next) as (keyof FocusPatch)[]).every(k => cur[k] === next[k]) ? m : { ...m, [id]: next };
  })])) as Record<CreativeFace, (p: FocusPatch) => void>, []);
  const here = focus[face] ?? {};
  // ── 49：托管额度与花钱确认卡 ──
  const [autonomy, setAutonomy] = useState<AutonomyState | null>(null);
  const [approvals, setApprovals] = useState<PaidApproval[]>([]);
  const [autoBusy, setAutoBusy] = useState(false);
  const [autoErr, setAutoErr] = useState('');
  const [approvalBusyId, setApprovalBusyId] = useState<string | null>(null);
  const [approvalErr, setApprovalErr] = useState('');
  const autoRunId = useRef<string | null>(null);
  const refreshAutonomy = useCallback((runId?: string | null) => adapter.assistantAutonomy(runId ?? undefined).then(r => {
    autoRunId.current = r.runId; setAutonomy(r.autonomy); setApprovals(r.approvals);
  }, () => { /* 读不到就保持默认「花钱先问」，不打断对话 */ }), [adapter]);
  // 50：等快照（登录态已恢复）到了再拉 vault / 托管额度，避免整页刷新恢复登录瞬间抢发请求拿到 500
  useEffect(() => { if (snap) void refreshAutonomy(); }, [snap != null, refreshAutonomy]); // eslint-disable-line react-hooks/exhaustive-deps
  // 世界流：新的 / 状态更新的确认卡 + 最新余额。已执行的顺手刷新左画布与素材候选。
  // 从快照游标起订（不要 0：那会让服务端把整条事件日志重放一遍）；历史卡由上面的 GET 补齐。
  // 不按首次见到的 runId 过滤：「新会话」会另开一条 run，过滤了就把新会话的卡全丢了。
  useEffect(() => {
    if (cursor == null) return;
    return adapter.subscribe(cursor, ev => {
      if (ev.type !== 'creative.approval') return;
      const d = ev.data;
      autoRunId.current = d.runId;
      if (!d.approval) { setAutonomy(d.autonomy); return; }
      const a = d.approval;
      let staleProgress = false;
      setApprovals(xs => {
        const cur = xs.find(x => x.id === a.id);
        // 绝不让晚到的 approved 进度广播把已落定（executed / failed / rejected）的卡回退成「执行中」
        if (cur && cur.status !== 'pending' && cur.status !== 'approved' && (a.status === 'pending' || a.status === 'approved')) {
          staleProgress = true;
          return xs;
        }
        return cur ? xs.map(x => x.id === a.id ? a : x) : [...xs, a];
      });
      if (!staleProgress) setAutonomy(d.autonomy);
      if (a.status === 'executed') bump();
    }, () => void refreshAutonomy());
  }, [adapter, cursor != null, bump, refreshAutonomy]); // eslint-disable-line react-hooks/exhaustive-deps
  // 50：存在执行中（approved / approvalBusyId）的花钱卡片时做 3 秒轻量轮询兜底，避免长耗时拆解/出片错漏 SSE 导致卡片停在「执行中…」
  const hasInflightApproval = Boolean(approvalBusyId) || approvals.some(a => a.status === 'approved');
  useEffect(() => {
    if (!hasInflightApproval) return;
    const t = window.setInterval(() => {
      void refreshAutonomy(autoRunId.current);
    }, 3000);
    return () => window.clearInterval(t);
  }, [hasInflightApproval, refreshAutonomy]);
  // 卡片落定后如果 approvalBusyId 仍挂着，立即解锁并刷新画布
  useEffect(() => {
    if (!approvalBusyId) return;
    const hit = approvals.find(a => a.id === approvalBusyId);
    if (hit && hit.status !== 'pending' && hit.status !== 'approved') {
      setApprovalBusyId(null);
      if (hit.status === 'executed') bump();
    }
  }, [approvals, approvalBusyId, bump]);
  const setMode = useCallback(async (mode: 'ask' | 'auto') => {
    if (autoBusy || autonomy?.mode === mode) return;
    setAutoBusy(true); setAutoErr('');
    try {
      const r = await adapter.setAssistantAutonomy({ runId: autoRunId.current ?? undefined, mode });
      autoRunId.current = r.runId; setAutonomy(r.autonomy); setApprovals(r.approvals);
    } catch (e) { setAutoErr(`权限没切过来：${(e as Error).message}`); }
    finally { setAutoBusy(false); }
  }, [adapter, autoBusy, autonomy?.mode]);
  const decide = useCallback(async (a: PaidApproval, decision: 'approve' | 'reject') => {
    const runId = a.runId || autoRunId.current;
    if (!runId || approvalBusyId) return;
    setApprovalBusyId(a.id); setApprovalErr('');
    try {
      const r = await adapter.decidePaidApproval(a.id, { runId, decision });
      setAutonomy(r.autonomy);
      setApprovals(xs => xs.some(x => x.id === r.approval.id) ? xs.map(x => x.id === r.approval.id ? r.approval : x) : [...xs, r.approval]);
      if (r.approval.status === 'executed') bump();
      if (r.approval.status === 'failed') setApprovalErr(r.approval.error || '这次没做成。');
    } catch (e) { setApprovalErr(`没点成：${(e as Error).message}`); }
    finally { setApprovalBusyId(null); }
  }, [adapter, approvalBusyId, bump]);
  const canvas = useMemo<CompanionCanvas>(() => {
    const c: CompanionCanvas = { face, autonomyMode: autonomy?.mode ?? 'ask' };
    for (const k of ['entityId', 'workId', 'sceneId', 'placeId', 'shotId', 'assetId'] as const) {
      if (here[k]) c[k] = here[k];
      else if (face === 'world' && (k === 'placeId' || k === 'entityId')) c[k] = null;
    }
    return c;
  }, [face, here, autonomy?.mode]);
  const ctxLabel = here.label ? { kind: FACE_ZH[face], label: here.label } : here.assetId ? { kind: FACE_ZH[face], label: '选中的资产' } : null;

  // ── 右栏：@ 候选（档案素材 + 公共库）与「带去使用」交接 ──
  const [tree, setTree] = useState<Awaited<ReturnType<CreativeAdapter['assetTree']>> | null>(null);
  const loadTree = useCallback(async () => { const t = await adapter.assetTree(); setTree(t); return t; }, [adapter]);
  const [vaultList, setVaultList] = useState<VaultSummary[] | null>(null), [vaultErr, setVaultErr] = useState<string | null>(null);
  const loadVault = useCallback(() => { adapter.vault.vaultAssets({ status: 'active' }).then(r => { setVaultList(r.assets); setVaultErr(null); }, e => setVaultErr((e as Error).message)); }, [adapter]);
  // 50：等快照到了（登录态已恢复）再拉素材树与公共库，整页刷新时不再抢发拿到瞬时 500
  useEffect(() => { if (!snap) return; void loadTree().catch(() => {}); loadVault(); }, [loadTree, loadVault, tick, snap != null]); // eslint-disable-line react-hooks/exhaustive-deps
  const assetAt = useMemo<AssetAt>(() => {
    const local = (tree?.assets ?? []).filter(a => a.status === 'active' && a.current?.versionId);
    const pinned = new Set(local.flatMap(a => a.legacyRef?.startsWith('vault_ref:') ? [a.legacyRef.slice('vault_ref:'.length)] : []));
    const options: AtOption[] = [
      ...local.map(a => ({ key: a.id, name: a.name, tag: KIND_ZH_DOCK[a.kind] ?? a.kind, pick: { assetId: a.id, versionId: a.current!.versionId, name: a.name } })),
      ...(vaultList ?? []).filter(v => v.status === 'active' && !pinned.has(v.id)).map(v => ({ key: `vault:${v.id}`, name: v.name, tag: `公共库 · ${TYPE_ZH[v.type] ?? v.type}`, vaultId: v.id, vaultType: v.type })),
    ];
    return { options, loadError: vaultErr, retry: loadVault, resolve: async o => {
      if (!o.vaultId) throw new Error('这个候选没有公共库 ID');
      const r = await adapter.vault.vaultRefToDossier(adapter.dossierId, o.vaultId);
      await loadTree().catch(() => {});
      return { assetId: r.assetId, versionId: r.versionId, name: o.name };
    } };
  }, [tree, vaultList, vaultErr, loadVault, adapter, loadTree]);
  const [handoff, setHandoff] = useState<DockHandoff | null>(null);
  const consume = useCallback((id: string) => setHandoff(h => h?.id === id ? null : h), []);
  // 04「带去使用」：芯片 + 起手草稿塞进右栏唯一的解语花，左侧带到作者选的那一面
  const carry = (c: Carry) => { setHandoff({ id: crypto.randomUUID(), pick: c.pick, draft: c.draft }); go({ face: c.face }); };
  const [commands, setCommands] = useState<KernelCommand[]>([]);
  useEffect(() => { adapter.commands('companion').then(r => setCommands(r.commands.filter(c => c.kind !== 'workflow')), () => setCommands([])); }, [adapter]);

  const title = snap?.world.title || dossier?.title || '世界观';
  const props = { file, reduced, chrome, dossier };
  const embed = (f: CreativeFace) => ({ embedded: true, canvasTarget: target?.face === f ? target : null, onFocusChange: onFocus[f], onNavigate: go, refresh: tick });
  const noSnap = <div className="cw-blank"><p>{snapErr ? `世界观没读出来：${snapErr}` : '载入中…'}</p>{snapErr && <button className="rh-btn" onClick={() => void loadSnap()}>重试</button>}</div>;
  const body = (f: CreativeFace) => f === 'world' ? <LiveWorld adapter={adapter} {...props} {...embed('world')} />
    : f === 'vault' ? <LiveVault adapter={adapter} canRef={!!snap} worldTitle={title} {...props} {...embed('vault')} onFace={f2 => go({ face: f2 })} onReferenced={async () => { await loadTree(); bump(); }} onCarry={carry} />
    : !snap ? noSnap
    : f === 'novel' ? <LiveNovel adapter={adapter} snapshot={snap} {...props} {...embed('novel')} onWorld={s => {
        // 50：从正文点实体跳去 01 世界时记下这一场，给一枚「← 回到正文」胶囊
        const n = focus.novel ?? {};
        if (n.workId) setReturnTo({ workId: n.workId, sceneId: n.sceneId ?? null, label: n.label ?? '刚才的场次' });
        go({ face: 'world', ...(s && s.kind !== 'leg' && s.kind !== 'rule' && s.kind !== 'mode' && s.kind !== 'edit' ? { entityId: s.id } : {}) });
      }} onVideo={() => go({ face: 'video' })} onVault={() => go({ face: 'vault' })} />
    : <LiveVideo adapter={adapter} snapshot={snap} {...props} {...embed('video')} onFace={f2 => go({ face: f2 })}
        directorCmd={dirCmd} onDirectorCmdDone={id => setDirCmd(c => c?.commandId === id ? null : c)} />;
  // 50：返回胶囊只在「正文 → 世界」这条路上出现；作者自己切回正文就收起来
  useEffect(() => { if (face === 'novel' || face === 'vault' || face === 'video') setReturnTo(null); }, [face]);

  return <BenchFrame code="CRTV" section="004" file={file} reduced={reduced} chrome={chrome} face={face} keepMounted onFace={f => setFace(f as CreativeFace)}
    shutterPolicy={shutterPolicy}
    faces={FACES}
    strip={<>《{title}》</>}
    tools={returnTo && face === 'world' ? <button type="button" className="cr-shell-back-inline" onClick={() => go({ face: 'novel', workId: returnTo.workId, sceneId: returnTo.sceneId })}
      title={`回到正文《${returnTo.label}》`}>← 回到正文{returnTo.label ? ` · ${returnTo.label}` : ''}</button> : undefined}
    shutterLines={f => [`> canvas · ${f.en.toLowerCase()}`, '> companion · attached', '> ready']}
    status={<><span><i className="en-sq" />《{title}》</span><span>解语花常驻</span><span>真实数据</span></>}>
    <div className="cr-shell">
      <div className="cr-shell-canvas">
        {FACES.filter(x => seen.has(x.id)).map(x => <div key={x.id} className="cr-shell-face" hidden={x.id !== face}>{body(x.id)}</div>)}
        {toast && <button type="button" className="cr-shell-toast" role="status" onClick={() => setToast(null)} title="点一下关掉">{toast.text}</button>}
      </div>
      <aside className="cr-shell-dock" aria-label="解语花">
        {autoErr && <p className="cw-ad-err" role="alert">{autoErr}</p>}
        <PhotoRef.Provider value={id => fileUrl(`/v1/creative/assets/files/${id}`)}>
        <CreativeAssistant adapter={adapter} modes={['creative_companion']} initialMode="creative_companion" onUpdate={bump}
          companion={{ canvas, label: ctxLabel,
            autonomy, autonomyBusy: autoBusy, onAutonomyMode: m => void setMode(m),
            approvals, approvalError: approvalErr, approvalBusyId, onDecide: (a, d) => void decide(a, d),
            onRunChange: id => {
              if (!id) { autoRunId.current = null; setAutonomy(null); setApprovals([]); setAutoErr(''); setApprovalErr(''); }
              else if (id !== autoRunId.current) { autoRunId.current = id; void refreshAutonomy(id); }
            } }}
          assetAt={assetAt} handoff={handoff} onHandoffConsumed={consume} commandOptions={commands} />
        </PhotoRef.Provider>
      </aside>
    </div>
  </BenchFrame>;
}
