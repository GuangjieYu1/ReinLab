/**
 * PRD 53 §2 & PRD 52 §4：01 世界默认「资产定妆墙」（场景空间墙 + 角色与设定墙）
 * 集成「派群研采景」「拖入照片/视频自动归类」「待认领图集与改派/移除」「去 03 拍戏」。
 */
import { useEffect, useRef, useState } from 'react';
import type { Entity, PlaceRefMedia, ScoutJobState, WorldSnapshot } from '../../../../../packages/contracts/src/creative';
import type { BlenderGenerateJob, CreativeAdapter } from './adapter';
import { fileUrl } from './PersonLook';
import { artUrl } from './MapArt';

type Props = {
  adapter: CreativeAdapter;
  snap: WorldSnapshot;
  portraits: Map<string, string>;
  readOnly: boolean;
  hasWork: boolean;
  onPickPlace: (placeId: string) => void;
  onFocusPlace?: (placeId: string) => void;
  onPickPerson: (personId: string) => void;
  onPickEvent: (eventId: string) => void;
  onPickRule: (ruleId: string) => void;
  onCreateEntity: (kind: 'place' | 'person') => void;
  onGoVideo: (placeId: string) => void;
  onSaveStyle?: (artStyle: string) => Promise<unknown> | void;
  onReload: () => Promise<unknown> | void;
};

const ART_STYLE_PRESETS: { id: string; label: string; value: string }[] = [
  { id: 'default', label: '默认 · 实拍电影', value: '' },
  { id: 'doc', label: '纪实人文摄影', value: '纪实人文电影摄影，35mm 胶片质感、自然环境光影、真实皮肤与织物纹理、克制低饱和电影调色' },
  { id: 'guofeng', label: '古风工笔写意', value: '新中式古风写意电影质感，宋画设色、柔和散射光、细腻丝绸织物与典雅留白层次' },
  { id: 'anime', label: '日系剧场版动画', value: '高品质日系剧场版动画，精致手绘赛璐璐线稿、通透光影与清澈空气透视' },
  { id: 'cg3d', label: '国风 3D 动画', value: '高品质国风 3D 院线动画，细腻次表面皮肤与真实衣料褶皱、东方电影级布光' },
  { id: 'scifi', label: '赛博霓虹科幻', value: '赛博朋克科幻电影摄影，变形宽银幕镜头眩光、冷青与暖霓虹对比、湿润金属与玻璃反光' },
  { id: 'oil', label: '复古胶片油画', value: '复古 70mm 胶片与古典油画质感，伦勃朗戏剧光影、浓郁色彩层次与胶片颗粒' },
  { id: 'epic', label: '史诗奇幻概念', value: '好莱坞奇幻史诗电影概念原画，宏大光影层次、写实材质细节与纵深大气透视' },
];

const PALETTE = ['#5e788a', '#925c4a', '#687c5c', '#80688c', '#968054', '#566c74'];
const swatchOf = (id: string) => PALETTE[[...id].reduce((a, c) => a + c.charCodeAt(0), 0) % PALETTE.length]!;

function placeSizeLabel(e: Entity): string {
  const b = e.place?.blenderScene?.bounds;
  if (b) {
    const dx = Math.abs(b.max[0] - b.min[0]);
    const dy = Math.abs(b.max[1] - b.min[1]);
    const dz = Math.abs(b.max[2] - b.min[2]);
    if (dx > 0.1 || dz > 0.1) return `${dx.toFixed(1)}×${dz.toFixed(1)}×${dy.toFixed(1)} m`;
  }
  const r = e.place?.room;
  if (r?.outline?.length) {
    const xs = r.outline.map(([x]) => x), zs = r.outline.map(([, z]) => z);
    const w = Math.max(...xs) - Math.min(...xs), d = Math.max(...zs) - Math.min(...zs);
    return `${w.toFixed(1)}×${d.toFixed(1)}×${r.height.toFixed(1)} m`;
  }
  return '尺寸待定';
}

function heroCandidatesOf(e: Entity, dossierId: string): string[] {
  const urls: string[] = [];
  // 封面永远优先显示实景参考图，不再用 Blender 3D 校验图顶替原始参考图
  for (const r of e.place?.refs ?? []) {
    if (r.kind === 'video') {
      if (r.posterUrl) urls.push(fileUrl(r.posterUrl));
      else if (r.posterFileId) urls.push(fileUrl(`/v1/creative/assets/files/${r.posterFileId}`));
      continue;
    }
    if (r.url) urls.push(fileUrl(r.url));
    else if (r.fileId) urls.push(fileUrl(`/v1/creative/assets/files/${r.fileId}`));
  }
  const lm = e.place?.localMap;
  if (lm?.layers?.image) urls.push(artUrl(dossierId, lm.layers.image));
  else if (lm?.arts?.length) {
    const picked = lm.arts[lm.arts.length - 1];
    if (picked?.image) urls.push(artUrl(dossierId, picked.image));
  }
  return urls;
}

function HeroThumb({ urls, name }: { urls: string[]; name: string }) {
  const [idx, setIdx] = useState(0);
  const key = urls.join('|');
  useEffect(() => { setIdx(0); }, [key]);
  const src = urls[idx];
  if (!src) return <div className="cw-wall-ph"><span>{name}</span><small>暂无画面 · 可采景或建 3D</small></div>;
  return <img src={src} alt={name} loading="lazy" onError={() => setIdx(i => i + 1)} />;
}

const PHASE_ZH: Record<string, string> = {
  queued: '排队', searching: '搜图', downloading: '拉取', extracting: '抽帧', classifying: '归类', done: '完成', failed: '失败',
};

export default function WorldBibleWall({
  adapter, snap, portraits, readOnly, hasWork,
  onPickPlace, onFocusPlace, onPickPerson, onPickEvent, onPickRule, onCreateEntity, onGoVideo, onSaveStyle, onReload,
}: Props) {
  const places = snap.entities.filter(e => e.kind === 'place');
  const persons = snap.entities.filter(e => e.kind === 'person');
  const unmatched = snap.unmatched ?? [];

  // ── 全片画风选择（作用于 01 立绘/定妆照、概念试画与 03 出片） ──
  const curArtStyle = (snap.world.artStyle ?? '').trim();
  const [styleDraft, setStyleDraft] = useState(curArtStyle);
  const [styleBusy, setStyleBusy] = useState(false);
  const [styleSaved, setStyleSaved] = useState(false);
  useEffect(() => { setStyleDraft(curArtStyle); }, [curArtStyle]);
  const applyArtStyle = async (next: string) => {
    if (readOnly || !onSaveStyle || styleBusy) return;
    const trimmed = next.trim();
    if (trimmed === curArtStyle) return;
    setStyleBusy(true);
    setStyleSaved(false);
    try {
      await onSaveStyle(trimmed);
      setStyleSaved(true);
      window.setTimeout(() => setStyleSaved(false), 1800);
    } finally {
      setStyleBusy(false);
    }
  };

  // ── 采景 / 上传面板状态 ──
  const [scoutOpen, setScoutOpen] = useState(false);
  const [scoutTargetPlace, setScoutTargetPlace] = useState<string>(''); // '' = 全部 / 自动归类
  const [scoutQuery, setScoutQuery] = useState(snap.world.title || '');
  const [scoutSelectedIds, setScoutSelectedIds] = useState<string[]>([]);
  const [scoutIncludeVideo, setScoutIncludeVideo] = useState(false);
  const [scoutVideoUrls, setScoutVideoUrls] = useState('');
  const [scoutMaxImages, setScoutMaxImages] = useState(6);
  const [scoutBudget, setScoutBudget] = useState('0.5');
  const [job, setJob] = useState<ScoutJobState | null>(null);
  const [scoutErr, setScoutErr] = useState('');
  const [dragOver, setDragOver] = useState<string | null>(null); // 'global' | placeId
  const fileInput = useRef<HTMLInputElement | null>(null);
  const uploadTargetRef = useRef<string | null>(null);

  // ── 实景图集查看 / 改派 / 移除 ──
  const [galleryTarget, setGalleryTarget] = useState<'unmatched' | string | null>(null);
  const [lightbox, setLightbox] = useState<PlaceRefMedia | null>(null);
  const [refBusy, setRefBusy] = useState<string | null>(null);
  const [rulesExpanded, setRulesExpanded] = useState(false);

  // ── Blender 建景模型选择（普通模式 / 强模型模式 / Magpie 全量模型）与一键建景任务 ──
  const [modelGroups, setModelGroups] = useState<{ provider: string; label: string; models: { id: string; label: string }[] }[]>([]);
  const [blenderPreset, setBlenderPreset] = useState<'normal' | 'strong' | 'custom'>('strong');
  const [blenderModel, setBlenderModel] = useState<string>('');
  const [blenderSpaceType, setBlenderSpaceType] = useState<'auto' | 'indoor' | 'outdoor'>('auto');
  const [genJob, setGenJob] = useState<BlenderGenerateJob | null>(null);
  const [genErr, setGenErr] = useState('');
  const [importingPlaceId, setImportingPlaceId] = useState<string | null>(null);
  const blendInput = useRef<HTMLInputElement | null>(null);
  const importTargetRef = useRef<{ placeId: string; expectedVersion?: number } | null>(null);

  useEffect(() => {
    if (!adapter.models) return;
    let alive = true;
    void Promise.all([adapter.models(), adapter.modelPrefs?.().catch(() => ({ prefs: {} })) ?? Promise.resolve({ prefs: {} })]).then(
      ([cat, prefRes]) => {
        if (!alive) return;
        setModelGroups(cat.groups.map(g => ({ provider: g.provider, label: g.label, models: g.models.map(m => ({ id: m.id, label: m.label })) })));
        const saved = (prefRes as { prefs?: Record<string, string> }).prefs?.blender;
        if (saved) {
          setBlenderModel(saved);
          setBlenderPreset('custom');
        }
      },
      () => {},
    );
    return () => { alive = false; };
  }, [adapter]);

  useEffect(() => {
    if (!genJob || !adapter.blenderGetGenerateJob) return;
    if (genJob.phase === 'done' || genJob.phase === 'failed') return;
    let alive = true;
    const h = window.setInterval(() => {
      void adapter.blenderGetGenerateJob!(genJob.jobId).then(next => {
        if (!alive) return;
        setGenJob(next);
        if (next.phase === 'done') void onReload();
        if (next.phase === 'failed' && next.error) setGenErr(next.error);
      }, () => {
        if (alive) {
          setGenErr('Blender 建景进度连接中断，请刷新查看结果。');
          setGenJob(cur => cur ? { ...cur, phase: 'failed' } : null);
          window.clearInterval(h);
        }
      });
    }, 2000);
    return () => { alive = false; window.clearInterval(h); };
  }, [genJob?.jobId, genJob?.phase, adapter, onReload]);

  const pickBlenderModel = (ref: string) => {
    setBlenderModel(ref);
    if (ref) {
      setBlenderPreset('custom');
      void adapter.setModelPref?.('blender', ref).catch(() => {});
    }
  };

  const triggerBuild3D = async (placeId: string) => {
    if (!adapter.blenderGeneratePlace) return;
    setGenErr('');
    onFocusPlace?.(placeId);
    try {
      const body = blenderPreset === 'custom' && blenderModel
        ? { model: blenderModel, spaceType: blenderSpaceType }
        : { preset: blenderPreset === 'strong' ? ('strong' as const) : ('normal' as const), spaceType: blenderSpaceType };
      const started = await adapter.blenderGeneratePlace(placeId, body);
      setGenJob(started.job);
    } catch (e) {
      setGenErr((e as Error).message);
    }
  };

  const openImportBlendFor = (placeId: string, expectedVersion?: number) => {
    importTargetRef.current = { placeId, expectedVersion };
    onFocusPlace?.(placeId);
    blendInput.current?.click();
  };

  const handleImportBlendFile = async (file: File | null) => {
    const target = importTargetRef.current;
    if (!file || !target || !adapter.blenderImportPlace) return;
    setGenErr('');
    setImportingPlaceId(target.placeId);
    try {
      await adapter.blenderImportPlace(target.placeId, file, target.expectedVersion);
      await onReload();
    } catch (e) {
      setGenErr((e as Error).message);
    } finally {
      setImportingPlaceId(null);
      if (blendInput.current) blendInput.current.value = '';
    }
  };

  // 轮询后台采景/上传任务进度（每 2 秒，终态停轮询并刷新世界）
  useEffect(() => {
    if (!job || !adapter.scoutGetJob) return;
    if (job.status === 'done' || job.status === 'partial' || job.status === 'failed') return;
    let alive = true;
    const h = window.setInterval(() => {
      void adapter.scoutGetJob!(job.jobId).then(next => {
        if (!alive) return;
        setJob(next);
        if (next.status === 'done' || next.status === 'partial' || next.status === 'failed') {
          void onReload();
        }
      }, () => {
        if (alive) {
          setScoutErr('采景任务进度连接中断，请刷新世界查看已入库参考图。');
          setJob(cur => cur ? { ...cur, status: 'failed' } : null);
          window.clearInterval(h);
        }
      });
    }, 2000);
    return () => { alive = false; window.clearInterval(h); };
  }, [job?.jobId, job?.status, adapter, onReload]);

  const openScoutFor = (placeId?: string) => {
    setScoutErr('');
    setScoutOpen(true);
    if (placeId) {
      setScoutTargetPlace(placeId);
      setScoutSelectedIds([placeId]);
    } else {
      setScoutTargetPlace('');
      setScoutSelectedIds(places.map(p => p.id));
    }
  };

  const triggerFilePick = (targetPlaceId: string | null) => {
    uploadTargetRef.current = targetPlaceId;
    fileInput.current?.click();
  };

  const doUploadFiles = async (fileList: FileList | File[], targetPlaceId: string | null) => {
    const arr = Array.from(fileList);
    if (!arr.length || !adapter.scoutUpload) return;
    setScoutErr('');
    setScoutOpen(true);
    try {
      const budgetNum = Number(scoutBudget);
      const started = await adapter.scoutUpload(arr, {
        targetPlaceId: targetPlaceId || null,
        maxCostCny: Number.isFinite(budgetNum) && budgetNum >= 0 ? budgetNum : 0.5,
      });
      setJob(started.job);
    } catch (e) {
      setScoutErr((e as Error).message);
    }
  };

  const startWebScout = async () => {
    if (!adapter.scoutStartJob) return;
    setScoutErr('');
    try {
      const budgetNum = Number(scoutBudget);
      const urls = scoutVideoUrls.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      const started = await adapter.scoutStartJob({
        query: scoutQuery.trim() || undefined,
        placeIds: scoutSelectedIds.length ? scoutSelectedIds : undefined,
        includeVideo: scoutIncludeVideo,
        videoUrls: urls.length ? urls : undefined,
        maxImagesPerPlace: scoutMaxImages,
        maxCostCny: Number.isFinite(budgetNum) && budgetNum >= 0 ? budgetNum : 0.5,
      });
      setJob(started.job);
    } catch (e) {
      setScoutErr((e as Error).message);
    }
  };

  const handleReassign = async (refId: string, nextPlaceId: string | null) => {
    if (!adapter.scoutReassignRef) return;
    setRefBusy(refId);
    try {
      await adapter.scoutReassignRef(refId, nextPlaceId);
      await onReload();
    } catch (e) {
      setScoutErr((e as Error).message);
    } finally {
      setRefBusy(null);
    }
  };

  const handleDeleteRef = async (refId: string) => {
    if (!adapter.scoutDeleteRef) return;
    setRefBusy(refId);
    try {
      await adapter.scoutDeleteRef(refId);
      if (lightbox?.id === refId) setLightbox(null);
      await onReload();
    } catch (e) {
      setScoutErr((e as Error).message);
    } finally {
      setRefBusy(null);
    }
  };

  const galleryPlace = galleryTarget && galleryTarget !== 'unmatched' ? places.find(p => p.id === galleryTarget) ?? null : null;
  const galleryRefs: PlaceRefMedia[] = galleryTarget === 'unmatched'
    ? unmatched
    : (galleryPlace?.place?.refs ?? []);

  return (
    <div className="cw-wall">
      <input
        ref={fileInput}
        type="file"
        multiple
        accept="image/jpeg,image/png,image/webp,video/mp4,video/quicktime,video/webm"
        style={{ display: 'none' }}
        onChange={e => {
          if (e.target.files?.length) void doUploadFiles(e.target.files, uploadTargetRef.current);
          e.target.value = '';
        }}
      />
      <input
        ref={blendInput}
        type="file"
        accept=".blend"
        style={{ display: 'none' }}
        onChange={e => { void handleImportBlendFile(e.target.files?.[0] ?? null); }}
      />

      {/* ── 1. 场景空间墙 ── */}
      <section className="cw-wall-sec" aria-label="场景空间墙">
        <header className="cw-wall-head">
          <div className="cw-wall-title">
            <span className="rh-micro">PLACES</span>
            <h3>场景空间墙 <em>{places.length}</em></h3>
          </div>
          {!readOnly && (
            <div className="cw-wall-acts">
              <div className="cw-seg" role="group" aria-label="Blender 建景档位" title="选择一键建 3D 或解语花建景使用的模型档位">
                <button aria-pressed={blenderPreset === 'normal'} onClick={() => setBlenderPreset('normal')}>普通模式</button>
                <button aria-pressed={blenderPreset === 'strong'} onClick={() => setBlenderPreset('strong')}>强模型</button>
              </div>
              {modelGroups.length > 0 && (
                <select
                  className="cw-aswork"
                  aria-label="Blender 建景模型"
                  value={blenderPreset === 'custom' ? blenderModel : ''}
                  onChange={e => {
                    const v = e.target.value;
                    if (!v) setBlenderPreset('strong');
                    else pickBlenderModel(v);
                  }}
                  title="可从 Magpie 与设置页已配置的全部模型中指定 Blender 建景大模型"
                >
                  <option value="">{blenderPreset === 'strong' ? '自动选强模型（Astra/Pro）' : '自动选普通模型（DeepSeek）'}</option>
                  {modelGroups.map(g => (
                    <optgroup key={g.provider} label={g.label}>
                      {g.models.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
                    </optgroup>
                  ))}
                </select>
              )}
              <select
                className="cw-aswork"
                aria-label="空间类型"
                value={blenderSpaceType}
                onChange={e => setBlenderSpaceType(e.target.value as 'auto' | 'indoor' | 'outdoor')}
                title="自动按地点名与尺度判别室内/室外，也可显式强制室内（切顶内部四视图自检）或室外"
              >
                <option value="auto">空间：自动判别</option>
                <option value="indoor">空间：室内展厅</option>
                <option value="outdoor">空间：室外建筑</option>
              </select>
              <button className="rh-btn is-solid" onClick={() => openScoutFor()}>派群研采景</button>
              <button
                className={`rh-btn cw-wall-drop${dragOver === 'global' ? ' is-over' : ''}`}
                onClick={() => triggerFilePick(null)}
                onDragOver={e => { e.preventDefault(); setDragOver('global'); }}
                onDragLeave={() => setDragOver(v => v === 'global' ? null : v)}
                onDrop={e => { e.preventDefault(); setDragOver(null); if (e.dataTransfer.files?.length) void doUploadFiles(e.dataTransfer.files, null); }}
                title="点击或拖入照片/自拍视频，自动抽帧并归类到对应地点"
              >
                拖入照片/视频自动归类
              </button>
              {unmatched.length > 0 && (
                <button className="rh-btn" onClick={() => setGalleryTarget('unmatched')}>
                  待认领 ({unmatched.length})
                </button>
              )}
              <button className="rh-btn" onClick={() => onCreateEntity('place')}>＋ 地点</button>
            </div>
          )}
        </header>

        {/* Blender 自动建景实时进度条 */}
        {(genJob || genErr) && (
          <div className="cw-scout-panel" role="status" aria-label="Blender 建景进度" style={{ padding: '8px 12px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' }}>
            <span>
              <strong>Blender 建景</strong>
              {genJob ? ` · ${genJob.placeName}（${genJob.modelRef.split('/').pop()}）：${genJob.message}` : ''}
              {genErr && (!genJob || genJob.phase !== 'failed') ? ` · ${genErr}` : ''}
            </span>
            <button className="cw-link" onClick={() => { setGenJob(null); setGenErr(''); }}>关闭</button>
          </div>
        )}

        {/* 群研采景 / 实时进度面板 */}
        {scoutOpen && (
          <div className="cw-scout-panel" role="region" aria-label="实景采集面板">
            <div className="cw-scout-top">
              <b>真实地点采景与上传归类</b>
              <button className="cw-link" onClick={() => setScoutOpen(false)}>收起</button>
            </div>
            <div className="cw-scout-form">
              <label>
                <span>检索词</span>
                <input value={scoutQuery} onChange={e => setScoutQuery(e.target.value)} placeholder="如：天津国家海洋博物馆" />
              </label>
              <label>
                <span>每地最多张数</span>
                <input type="number" min={1} max={20} value={scoutMaxImages} onChange={e => setScoutMaxImages(Math.max(1, Math.min(20, Number(e.target.value) || 6)))} />
              </label>
              <label>
                <span>视觉归类预算（元，0=免费降级）</span>
                <input type="number" min={0} max={20} step={0.1} value={scoutBudget} onChange={e => setScoutBudget(e.target.value)} />
              </label>
              <label className="cw-scout-check">
                <input type="checkbox" checked={scoutIncludeVideo} onChange={e => setScoutIncludeVideo(e.target.checked)} />
                <span>同时搜索 B站公开视频并抽帧</span>
              </label>
            </div>
            {places.length > 0 && (
              <div className="cw-scout-places">
                <span className="rh-micro">采集地点：</span>
                {places.map(p => {
                  const on = scoutSelectedIds.includes(p.id);
                  return (
                    <label key={p.id} className="cw-scout-chip" data-on={on || undefined}>
                      <input
                        type="checkbox"
                        checked={on}
                        onChange={() => setScoutSelectedIds(cur => on ? cur.filter(x => x !== p.id) : [...cur, p.id])}
                      />
                      {p.name}
                    </label>
                  );
                })}
              </div>
            )}
            <label className="cw-scout-urls">
              <span>可选：粘贴公开视频链接（每行一条，自动抽关键帧并归类）</span>
              <textarea rows={2} value={scoutVideoUrls} onChange={e => setScoutVideoUrls(e.target.value)} placeholder="https://www.bilibili.com/video/BV..." />
            </label>
            <div className="cw-row">
              <button className="rh-btn is-solid" disabled={job?.status === 'running'} onClick={() => void startWebScout()}>
                {job?.status === 'running' ? '采景进行中…' : '开始派群研采景'}
              </button>
              <button className="rh-btn" disabled={job?.status === 'running'} onClick={() => triggerFilePick(scoutTargetPlace || null)}>
                选择本地照片 / 视频{scoutTargetPlace ? ` → ${places.find(p => p.id === scoutTargetPlace)?.name ?? ''}` : '（自动归类）'}
              </button>
              {scoutTargetPlace && (
                <button className="cw-link" onClick={() => setScoutTargetPlace('')}>改为自动归类</button>
              )}
            </div>
            {scoutErr && <p className="cw-warn" role="alert">{scoutErr}</p>}
            {job && (
              <div className="cw-scout-prog">
                <div className="cw-scout-prog-head">
                  <b>任务状态：{job.status}</b>
                  <small>
                    视觉费用：{job.costCny.known && job.costCny.value != null ? `¥${job.costCny.value.toFixed(3)}` : '未知'}
                  </small>
                </div>
                <ul>
                  {job.workers.map((w, i) => (
                    <li key={i} data-phase={w.phase}>
                      <b>{w.name}</b>
                      <em>{PHASE_ZH[w.phase] ?? w.phase}</em>
                      <span>收 {w.collected} · 归入 {w.matched} · 待认领 {w.unmatched}{w.duplicates ? ` · 重复 ${w.duplicates}` : ''}</span>
                      {w.error && <small className="cw-warn">{w.error}</small>}
                    </li>
                  ))}
                </ul>
                {job.warnings.length > 0 && (
                  <p className="cw-warn">{job.warnings.join('；')}</p>
                )}
              </div>
            )}
          </div>
        )}

        {/* 实景参考图集 / 待认领面板 */}
        {galleryTarget && (
          <div className="cw-scout-gallery" role="region" aria-label="实景图集">
            <div className="cw-scout-top">
              <b>{galleryTarget === 'unmatched' ? `待认领实景（${unmatched.length} 张）` : `「${galleryPlace?.name ?? ''}」实景参考（${galleryRefs.length} 张）`}</b>
              <button className="cw-link" onClick={() => setGalleryTarget(null)}>关闭图集</button>
            </div>
            {!galleryRefs.length ? (
              <p className="cw-muted">当前没有实景图，可点击「派群研采景」或拖入照片/视频。</p>
            ) : (
              <div className="cw-ref-grid">
                {galleryRefs.map(r => {
                  const isVideo = r.kind === 'video';
                  const src = fileUrl(r.url || `/v1/creative/assets/files/${r.fileId}`);
                  const poster = isVideo
                    ? (r.posterUrl ? fileUrl(r.posterUrl) : r.posterFileId ? fileUrl(`/v1/creative/assets/files/${r.posterFileId}`) : '')
                    : src;
                  const curPlaceId = galleryTarget === 'unmatched' ? '' : galleryTarget;
                  return (
                    <figure key={r.id} className="cw-ref-card">
                      {isVideo && !poster ? (
                        <video src={src} preload="metadata" muted playsInline onClick={() => setLightbox(r)} style={{ width: '100%', height: 110, objectFit: 'cover', cursor: 'pointer' }} />
                      ) : (
                        <img src={poster} alt={r.caption} loading="lazy" onClick={() => setLightbox(r)} />
                      )}
                      <figcaption>
                        <b>{r.caption}</b>
                        <small>
                          {isVideo ? `完整视频${r.durationSec ? ` · ${Math.round(r.durationSec)}s` : ''}` : r.kind === 'video_frame' ? '视频抽帧' : '照片'}
                          {r.angle ? ` · ${r.angle}` : ''}
                          {r.lighting ? ` · ${r.lighting}` : ''}
                        </small>
                        {r.architectureNotes && <p>{r.architectureNotes}</p>}
                        {r.sourceUrl && <a href={r.sourceUrl} target="_blank" rel="noreferrer" className="cw-link">公开来源</a>}
                        {!readOnly && (
                          <div className="cw-ref-acts">
                            <select
                              aria-label="改派地点"
                              disabled={refBusy === r.id}
                              value={curPlaceId}
                              onChange={e => void handleReassign(r.id, e.target.value || null)}
                            >
                              <option value="">待认领</option>
                              {places.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                            </select>
                            <button className="cw-link" disabled={refBusy === r.id} onClick={() => void handleDeleteRef(r.id)}>移除</button>
                          </div>
                        )}
                      </figcaption>
                    </figure>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* 地点卡片网格 */}
        {!places.length ? (
          <div className="cw-wall-empty">
            <p className="cw-muted">还没有地点。先建一个地点，或在右侧跟解语花聊你的故事场景。</p>
            {!readOnly && <button className="rh-btn is-solid" onClick={() => onCreateEntity('place')}>建第一个地点</button>}
          </div>
        ) : (
          <div className="cw-wall-grid">
            {places.map(place => {
              const bs = place.place?.blenderScene;
              const refsCount = place.place?.refs?.length ?? 0;
              const urls = heroCandidatesOf(place, snap.world.dossierId);
              return (
                <article
                  key={place.id}
                  className={`cw-wall-card${dragOver === place.id ? ' is-over' : ''}`}
                  onDragOver={e => { e.preventDefault(); setDragOver(place.id); }}
                  onDragLeave={() => setDragOver(v => v === place.id ? null : v)}
                  onDrop={e => {
                    e.preventDefault();
                    setDragOver(null);
                    if (!readOnly && e.dataTransfer.files?.length) void doUploadFiles(e.dataTransfer.files, place.id);
                  }}
                >
                  <button className="cw-wall-hero" onClick={() => onPickPlace(place.id)} title="点开查看与编辑地点详情">
                    <HeroThumb urls={urls} name={place.name} />
                  </button>
                  <div className="cw-wall-body">
                    <div className="cw-wall-name">
                      <b onClick={() => onPickPlace(place.id)}>{place.name}</b>
                      <small>{placeSizeLabel(place)}</small>
                    </div>
                    <div className="cw-wall-badges">
                      {bs && <em className="is-blender" title={`原件 ${bs.sourcePolyCount.toLocaleString()} 面`}>Blender v{bs.version}</em>}
                      <button
                        className="cw-wall-refbtn"
                        onClick={e => { e.stopPropagation(); onFocusPlace?.(place.id); if (refsCount > 0) setGalleryTarget(place.id); else openScoutFor(place.id); }}
                      >
                        实景参考 {refsCount} 张
                      </button>
                    </div>
                    {place.summary && <p className="cw-wall-sum">{place.summary}</p>}
                    <div className="cw-wall-card-acts">
                      <button
                        className="rh-btn"
                        title={hasWork ? '切到 03 分镜定位该地点' : '请先在 02 正文建一部作品'}
                        onClick={e => { e.stopPropagation(); onFocusPlace?.(place.id); onGoVideo(place.id); }}
                      >
                        去 03 拍戏
                      </button>
                      {!readOnly && adapter.blenderGeneratePlace && (
                        <button
                          className="rh-btn"
                          disabled={Boolean(genJob && genJob.phase !== 'done' && genJob.phase !== 'failed')}
                          onClick={e => { e.stopPropagation(); void triggerBuild3D(place.id); }}
                          title="按地点信息与实景参考自动调用选定建景模型生成/重建 3D 场景"
                        >
                          {genJob && genJob.placeId === place.id && genJob.phase !== 'done' && genJob.phase !== 'failed'
                            ? '建景中…'
                            : bs ? '重建 3D' : '建 3D'}
                        </button>
                      )}
                      {!readOnly && adapter.blenderImportPlace && (
                        <button
                          className="rh-btn"
                          disabled={Boolean(importingPlaceId)}
                          onClick={e => { e.stopPropagation(); openImportBlendFor(place.id, bs?.version); }}
                          title="导入外部 .blend 工程，自动在无头 Blender 中减面生成网页预览并留存原件"
                        >
                          {importingPlaceId === place.id ? '导入中…' : '导入 .blend'}
                        </button>
                      )}
                      {!readOnly && (
                        <button className="rh-btn" onClick={e => { e.stopPropagation(); onFocusPlace?.(place.id); openScoutFor(place.id); }}>
                          采景 / 上传
                        </button>
                      )}
                      {bs?.blendDownloadUrl && (
                        <a
                          className="rh-btn"
                          href={fileUrl(bs.blendDownloadUrl)}
                          download={`${place.name}.blend`}
                          onClick={e => e.stopPropagation()}
                        >
                          下载 .blend
                        </a>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* ── 1.5 全片画风选择（定妆照与出片共用） ── */}
      <section className="cw-wall-sec cw-style-sec" aria-label="全片画风选择">
        <header className="cw-wall-head">
          <div className="cw-wall-title">
            <span className="rh-micro">ART STYLE</span>
            <h3>画风选择</h3>
          </div>
          <span className="cw-style-hint">
            {styleBusy ? '保存中…' : styleSaved ? '已同步到立绘与出片' : '全片共用：定妆照、概念试画与 03 出片均按此画风生成'}
          </span>
        </header>
        <div className="cw-style-box">
          <div className="cw-style-presets" role="group" aria-label="预设画风">
            {ART_STYLE_PRESETS.map(preset => {
              const active = preset.value === '' ? !curArtStyle : curArtStyle === preset.value;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className="cw-style-chip"
                  aria-pressed={active}
                  disabled={readOnly || styleBusy}
                  onClick={() => { setStyleDraft(preset.value); void applyArtStyle(preset.value); }}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
          <form
            className="cw-style-custom"
            onSubmit={e => { e.preventDefault(); void applyArtStyle(styleDraft); }}
          >
            <input
              type="text"
              aria-label="自定义画风描述"
              value={styleDraft}
              disabled={readOnly || styleBusy}
              onChange={e => setStyleDraft(e.target.value)}
              placeholder="自定义画风描述（留空则使用默认实拍电影质感）"
            />
            {!readOnly && (
              <button
                type="submit"
                className="rh-btn"
                disabled={styleBusy || styleDraft.trim() === curArtStyle}
              >
                保存画风
              </button>
            )}
          </form>
        </div>
      </section>

      {/* ── 2. 角色与设定墙 ── */}
      <section className="cw-wall-sec" aria-label="角色与设定墙">
        <header className="cw-wall-head">
          <div className="cw-wall-title">
            <span className="rh-micro">CHARACTERS</span>
            <h3>角色定妆墙 <em>{persons.length}</em></h3>
          </div>
          {!readOnly && <button className="rh-btn" onClick={() => onCreateEntity('person')}>＋ 人物</button>}
        </header>
        {!persons.length ? (
          <p className="cw-muted">还没有人物设定。</p>
        ) : (
          <div className="cw-wall-grid cw-wall-persons">
            {persons.map(person => {
              const img = portraits.get(person.id) ?? (person.person?.portrait?.url ? fileUrl(person.person.portrait.url) : '');
              const h = person.person?.body?.heightM;
              return (
                <article key={person.id} className="cw-wall-card cw-person-card" onClick={() => onPickPerson(person.id)}>
                  <div className="cw-person-pic">
                    {img ? <img src={img} alt={person.name} loading="lazy" /> : <div className="cw-wall-ph"><b>{person.name.slice(0, 1)}</b><small>未绘立绘</small></div>}
                  </div>
                  <div className="cw-wall-body">
                    <div className="cw-wall-name">
                      <b>{person.name}</b>
                      <span className="cw-person-meta">
                        <i className="cw-swatch" style={{ background: swatchOf(person.id) }} />
                        {h ? `${h} m` : ''}
                      </span>
                    </div>
                    <p className="cw-wall-sum">{person.person?.look || person.summary || '尚未补充外貌与简介'}</p>
                    <div className="cw-wall-card-acts">
                      <button className="rh-btn" onClick={e => { e.stopPropagation(); onPickPerson(person.id); }}>
                        {img ? '查看定妆' : '绘制立绘'}
                      </button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}

        {/* 规则与事件紧凑条 */}
        {(snap.rules.length > 0 || snap.events.length > 0) && (
          <div className="cw-wall-strip">
            <div className="cw-wall-strip-row">
              <span className="rh-micro">规则 ({snap.rules.length})</span>
              <div className="cw-wall-chips">
                {(rulesExpanded ? snap.rules : snap.rules.slice(0, 5)).map(r => (
                  <button key={r.id} className="cw-chip-btn" onClick={() => onPickRule(r.id)}>{r.text.slice(0, 32)}</button>
                ))}
                {snap.rules.length > 5 && (
                  <button className="cw-link" onClick={() => setRulesExpanded(v => !v)}>
                    {rulesExpanded ? '收起' : `展开全部 ${snap.rules.length} 条`}
                  </button>
                )}
              </div>
            </div>
            {snap.events.length > 0 && (
              <div className="cw-wall-strip-row">
                <span className="rh-micro">事件 ({snap.events.length})</span>
                <div className="cw-wall-chips">
                  {snap.events.slice(0, 6).map(ev => (
                    <button key={ev.id} className="cw-chip-btn" onClick={() => onPickEvent(ev.id)}>
                      {ev.start?.label ? `${ev.start.label} · ` : ''}{ev.title}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* 大图灯箱 */}
      {lightbox && (
        <div className="pl-big" role="dialog" aria-label="实景原图预览" onClick={() => setLightbox(null)}>
          <div className="cw-lightbox-inner" onClick={e => e.stopPropagation()}>
            {lightbox.kind === 'video' ? (
              <video
                src={fileUrl(lightbox.url || `/v1/creative/assets/files/${lightbox.fileId}`)}
                poster={lightbox.posterUrl ? fileUrl(lightbox.posterUrl) : lightbox.posterFileId ? fileUrl(`/v1/creative/assets/files/${lightbox.posterFileId}`) : undefined}
                controls
                autoPlay
                style={{ maxWidth: '88vw', maxHeight: '72vh', background: '#000' }}
              />
            ) : (
              <img src={fileUrl(lightbox.url || `/v1/creative/assets/files/${lightbox.fileId}`)} alt={lightbox.caption} />
            )}
            <div className="cw-lightbox-meta">
              <b>{lightbox.caption}</b>
              <span>{[lightbox.angle, lightbox.lighting, lightbox.architectureNotes].filter(Boolean).join(' · ')}</span>
              {lightbox.sourceUrl && <a href={lightbox.sourceUrl} target="_blank" rel="noreferrer" className="cw-link">来源链接</a>}
              <button className="rh-btn" onClick={() => setLightbox(null)}>关闭</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
