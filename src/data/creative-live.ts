// 创作台 live 适配器：控制面 /v1/creative/worlds/*（design/prd/20-creative-contract.md §2）。
import type { CreativeOp, CreativeViewing, TakeRefs, UndoWorldResult } from '../../packages/contracts/src/creative';
import type { Catalog, Cost, KimodoStatus, SearchResult, VaultAsset, VaultSource, VaultSummary } from '../../packages/contracts/src/vault';
import { CreativeError, type CreativeAdapter, type CreativeStreamEvent, type UndoRequest, type VaultAdapter } from '../components/workbenches/creative/live/adapter';
import { readEventStream, request } from './research-live';

const enc = encodeURIComponent;

async function call<T>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body?: unknown, key?: string): Promise<T> {
  try { return await request(method, path, body, key) as T; }
  catch (e) { const x = e as { message?: string; code?: string; detail?: unknown }; throw new CreativeError(x.message ?? '没有成功', x.code ?? 'UNKNOWN', x.detail); }
}

// 42：有副作用的写请求重试要复用同一个 Idempotency-Key（同键同载荷回原收据），
// 所以按「调用点 + 载荷」记住一次键，成功或载荷变了才换新的。
// 失败保留键供重试复用，成功即丢弃。
const idemKeys = new Map<string, string>();
async function write<T>(method: 'POST' | 'PATCH' | 'DELETE', path: string, body: unknown): Promise<T> {
  const stamp = `${method} ${path}\u0000${JSON.stringify(body)}`;
  let key = idemKeys.get(stamp);
  if (!key) { key = crypto.randomUUID(); idemKeys.set(stamp, key); }
  const value = await call<T>(method, path, body, key);
  idemKeys.delete(stamp);
  return value;
}
/** 服务端给的 /v1/creative/... 文件 URL 走 /backend 代理，GLTFLoader 与 <img> 同源带登录 Cookie（同 PersonLook.fileUrl）。 */
const viaBackend = (u: string) => (u.startsWith('/v1/') ? '/backend' + u : u);
const summaryUrls = (s: VaultSummary): VaultSummary => ({ ...s, thumbUrl: s.thumbUrl ? viaBackend(s.thumbUrl) : null });
const assetUrls = (a: VaultAsset): VaultAsset => ({ ...a, thumbUrl: a.thumbUrl ? viaBackend(a.thumbUrl) : null, files: a.files.map(f => ({ ...f, url: viaBackend(f.url) })) });
const sourceUrls = (s: VaultSource): VaultSource => ({ ...s, videoUrl: viaBackend(s.videoUrl) });
const takeRefsUrls = (r: TakeRefs): TakeRefs => ({
  ...r,
  refs: r.refs.map(x => ({ ...x, thumbUrl: viaBackend(x.thumbUrl) })),
  cast: r.cast.map(c => ({ ...c, thumbs: c.thumbs.map(t => ({ ...t, thumbUrl: viaBackend(t.thumbUrl) })) })),
  scene: {
    ...r.scene,
    thumbUrl: r.scene.thumbUrl ? viaBackend(r.scene.thumbUrl) : null,
    ...(r.scene.sceneCandidates ? { sceneCandidates: r.scene.sceneCandidates.map(x => ({ ...x, thumbUrl: viaBackend(x.thumbUrl) })) } : {}),
  },
});
const catalogUrls = (c: Catalog): Catalog => ({ rigs: c.rigs.map(r => ({ ...r, modelUrl: viaBackend(r.modelUrl), clips: r.clips.map(x => ({ ...x, url: viaBackend(x.url) })) })) });

function createVaultAdapter(): VaultAdapter {
  return {
    vaultAssets: async q => {
      const qs = new URLSearchParams({ ...(q?.type ? { type: q.type } : {}), ...(q?.status ? { status: q.status } : {}) }).toString();
      const r = await call<{ assets: VaultSummary[] }>('GET', `/v1/creative/vault/assets${qs ? `?${qs}` : ''}`);
      return { assets: r.assets.map(summaryUrls) };
    },
    vaultAsset: async id => assetUrls(await call<VaultAsset>('GET', `/v1/creative/vault/assets/${enc(id)}`)),
    vaultCreate: async body => assetUrls(await write<VaultAsset>('POST', '/v1/creative/vault/assets', body)),
    vaultPatch: async (id, patch) => assetUrls(await write<VaultAsset>('PATCH', `/v1/creative/vault/assets/${enc(id)}`, patch)),
    vaultDelete: id => write('DELETE', `/v1/creative/vault/assets/${enc(id)}`, {}),
    vaultRestore: async id => assetUrls(await write<VaultAsset>('POST', `/v1/creative/vault/assets/${enc(id)}/restore`, {})),
    vaultRefToDossier: (dossierId, vaultId) => write('POST', `/v1/creative/worlds/${enc(dossierId)}/vault-refs`, { vaultId }),
    // 搜索无副作用：服务端不走幂等收据，但仍是非 GET，request 统一带 CSRF 与一次性键。
    vaultSearch: async body => {
      const r = await call<SearchResult>('POST', '/v1/creative/vault/search', body);
      return { ...r, local: r.local.map(x => ({ ...x, asset: summaryUrls(x.asset) })) };
    },
    vaultImportWeb: async slug => assetUrls(await write<VaultAsset>('POST', '/v1/creative/vault/import-web', { slug })),
    mesh2motionCatalog: async () => catalogUrls(await call<Catalog>('GET', '/v1/creative/mesh2motion/catalog')),
    mesh2motionCompile: async body => assetUrls(await write<VaultAsset>('POST', '/v1/creative/mesh2motion/compile', body)),
    vaultDecompose: body => write('POST', '/v1/creative/vault/decompositions', body),
    vaultTurnaround: async (assetId, maxCostCny) => {
      const r = await write<{ asset: VaultAsset; cost: Cost }>('POST', `/v1/creative/vault/assets/${enc(assetId)}/turnaround`, { maxCostCny });
      return { ...r, asset: assetUrls(r.asset) };
    },
    vaultDecomposition: id =>call('GET', `/v1/creative/vault/decompositions/${enc(id)}`),
    vaultSources: async () => {
      const r = await call<{ sources: VaultSource[] }>('GET', '/v1/creative/vault/sources');
      return { sources: r.sources.map(sourceUrls) };
    },
    vaultFetchSource: async req => sourceUrls(await write<VaultSource>('POST', '/v1/creative/vault/sources/fetch', req)),
    kimodoStatus: () => call<KimodoStatus>('GET', '/v1/creative/vault/kimodo/status'),
    synthesizeKimodoMotion: async body => assetUrls(await write<VaultAsset>('POST', '/v1/creative/vault/motion/synthesize', body)),
    resynthesizeKimodoMotion: async (id, body) => assetUrls(await write<VaultAsset>('POST', `/v1/creative/vault/assets/${enc(id)}/resynthesize`, body)),
  };
}

// 41 第一批：后端还没收 viewing 时（严格校验 → 400 INVALID_INPUT，校验在任何副作用之前），去掉它重发一次，之后这页都不再带。
let viewingAccepted = true;
async function withViewing<T>(viewing: CreativeViewing | null | undefined, send: (extra: { viewing?: CreativeViewing }) => Promise<T>): Promise<T> {
  if (!viewing || !viewingAccepted) return send({});
  try { return await send({ viewing }); }
  catch (e) { if ((e as CreativeError).code !== 'INVALID_INPUT') throw e; viewingAccepted = false; return send({}); }
}

/** 公共库按账号，不随档案变：整页共用一个。 */
const vaultAdapter = createVaultAdapter();

export function createLiveCreativeAdapter(dossierId: string): CreativeAdapter {
  const base = `/v1/creative/worlds/${enc(dossierId)}`;
  return {
    kind: 'live',
    dossierId,
    vault: vaultAdapter,
    works: () => call('GET', `${base}/works`),
    work: id => call('GET', `${base}/works/${enc(id)}`),
    createWork: (title, targetWords) => call('POST', `${base}/works`, { kind: 'novel', title, targetWords }),
    workOps: (id, baseRevision, ops) => call('POST', `${base}/works/${enc(id)}/ops`, { baseRevision, ops }),
    proposals: filters => call('GET', `${base}/proposals?${new URLSearchParams(filters)}`),
    generate: (id, req) => call('POST', `${base}/works/${enc(id)}/generate`, req),
    generation: (_id, job, stop) => call(stop ? 'POST' : 'GET', `${base}/generate/${enc(job)}${stop ? '/stop' : ''}`, stop ? {} : undefined),
    importText: async (id, text, title) => {
      const { assetId } = await call<{ assetId: string }>('POST', `${base}/assets`, { name: title || '导入原文', content: text, format: 'text' });
      return call('POST', `${base}/works/${enc(id)}/import`, { assetId });
    },
    importPreview: (id, text) => call('POST', `${base}/works/${enc(id)}/import/preview`, { text }),
    importJob: (id, action) => call(action ? 'POST' : 'GET', `${base}/imports/${enc(id)}${action ? '/' + action : ''}`, action ? {} : undefined),
    exportWork: async (id, format) => {
      const res = await fetch(`/backend${base}/works/${enc(id)}/export?format=${format}`, { credentials: 'same-origin' });
      if (!res.ok) { const error = await res.json().catch(() => null); throw new Error(error?.message || '导出失败'); }
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a'); a.href = url; a.download = `小说.${format}`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
    models: () => call('GET', '/v1/kernel/models'),
    modelPrefs: () => call('GET', '/v1/kernel/model-prefs?bench=creative'),
    setModelPref: (role, model) => call('PUT', '/v1/kernel/model-prefs', { bench: 'creative', role, model }),
    startAssistant: async (query, mode, workId, sceneId, placeId, model, viewing, attach, idemKey) => {
      const body = { dossierId, query, mode, workId, sceneId, ...(placeId ? { placeId } : {}), ...(model ? { model } : {}), ...(attach?.length ? { attach } : {}) };
      const run = await withViewing(viewing, v => call<{ id: string }>('POST', '/v1/kernel/runs', { ...body, ...v }, idemKey));
      localStorage.setItem(`creative-assistant:${dossierId}:${mode}`, run.id);
      return run;
    },
    // 48：解语花。记下 runId，刷新后 runs() 按 creative_companion 恢复同一条会话。
    companionTurn: async (body, idemKey) => {
      const req = { ...body, role: 'companion' as const };
      const run = idemKey ? await call<{ id: string; role: 'companion'; reused: boolean }>('POST', `${base}/assistant/turns`, req, idemKey)
        : await write<{ id: string; role: 'companion'; reused: boolean }>('POST', `${base}/assistant/turns`, req);
      localStorage.setItem(`creative-assistant:${dossierId}:creative_companion`, run.id);
      return run;
    },
    sayAssistant: (id, query, about, viewing, attach, idemKey) => withViewing(viewing, v => call('POST', `/v1/kernel/runs/${enc(id)}/messages`, { query, ...(about ? { about } : {}), ...(attach?.length ? { attach } : {}), ...v }, idemKey)),
    // 49：托管额度。不带 runId 时服务端按档案找最近一条 companion 会话，切「新会话」后也不会写错 run。
    assistantAutonomy: runId => call('GET', `${base}/assistant/autonomy${runId ? `?runId=${enc(runId)}` : ''}`),
    setAssistantAutonomy: body => write('POST', `${base}/assistant/autonomy`, body),
    decidePaidApproval: (approvalId, body) => write('POST', `${base}/assistant/approvals/${enc(approvalId)}/decide`, body),
    preview: (pid, workId) => call('GET', `${base}/proposals/${enc(pid)}/preview${workId ? `?workId=${enc(workId)}` : ''}`),
    whitebox: (pid, version) => call('GET', `${base}/places/${enc(pid)}/whitebox${version ? `?version=${version}` : ''}`),
    shots: (wid, sid) => call('GET', `${base}/works/${enc(wid)}/scenes/${enc(sid)}/shots`),
    browserOpen: url => call('POST', '/v1/creative/browser/open', { url }),
    browserSites: () => call('GET', '/v1/creative/browser/sites'),
    browserClear: domain => call('DELETE', `/v1/creative/browser/sites${domain ? '/' + enc(domain) : ''}`),
    drawTake: (shotId, req) => call('POST', `${base}/shots/${enc(shotId)}/takes`, req),
    takeRefs: async shotId => takeRefsUrls(await call<TakeRefs>('GET', `${base}/shots/${enc(shotId)}/take-refs`)),
    retryTake: takeId => call('POST', `${base}/takes/${enc(takeId)}/retry`, {}),
    selectTake: (shotId, takeId) => call('PUT', `${base}/shots/${enc(shotId)}/selected`, { takeId }),
    cutScene: sceneId => call('POST', `${base}/scenes/${enc(sceneId)}/cut`, {}),
    uploadPreview: async (shotId, video, poster) => {
      const form = new FormData();
      form.append('video', video, video.type.includes('mp4') ? 'preview.mp4' : 'preview.webm');
      if (poster) form.append('poster', poster, 'poster.png');
      const res = await fetch(`/backend${base}/shots/${enc(shotId)}/preview`, { method: 'POST', body: form, credentials: 'same-origin', headers: { 'X-ReinLab-CSRF': '1', 'Idempotency-Key': crypto.randomUUID() } });
      const value = await res.json().catch(() => null);
      if (!res.ok) throw new CreativeError(value?.message ?? '预演片段没传上去', value?.code ?? `HTTP_${res.status}`, value);
      return value;
    },
    blenderRenderShot: (shotId, opts = {}) => call('POST', `${base}/shots/${enc(shotId)}/blender/render`, opts),
    blenderStartSceneRender: (sceneId, body) => call('POST', `${base}/scenes/${enc(sceneId)}/blender/render`, body),
    blenderGetJob: jobId => call('GET', `${base}/blender/jobs/${enc(jobId)}`),
    blenderGeneratePlace: (placeId, body) => call('POST', `${base}/places/${enc(placeId)}/blender/generate`, body),
    blenderGetGenerateJob: jobId => call('GET', `${base}/blender/generate-jobs/${enc(jobId)}`),
    blenderImportPlace: async (placeId, file, expectedVersion) => {
      const form = new FormData();
      form.append('file', file, file.name || 'scene.blend');
      if (typeof expectedVersion === 'number') form.append('expectedVersion', String(expectedVersion));
      const res = await fetch(`/backend${base}/places/${enc(placeId)}/blender/import`, {
        method: 'POST',
        body: form,
        credentials: 'same-origin',
        headers: { 'X-ReinLab-CSRF': '1', 'Idempotency-Key': crypto.randomUUID() },
      });
      const value = await res.json().catch(() => null);
      if (!res.ok) throw new CreativeError(value?.message ?? '导入 .blend 工程失败', value?.code ?? `HTTP_${res.status}`, value);
      return value;
    },
    scoutUpload: async (files, opts = {}) => {
      const form = new FormData();
      for (const f of files) form.append('files', f, f.name);
      if (opts.targetPlaceId) form.append('targetPlaceId', opts.targetPlaceId);
      if (typeof opts.maxCostCny === 'number') form.append('maxCostCny', String(opts.maxCostCny));
      const res = await fetch(`/backend${base}/scout/upload`, {
        method: 'POST',
        body: form,
        credentials: 'same-origin',
        headers: { 'X-ReinLab-CSRF': '1', 'Idempotency-Key': crypto.randomUUID() },
      });
      const value = await res.json().catch(() => null);
      if (!res.ok) throw new CreativeError(value?.message ?? '上传实景素材失败', value?.code ?? `HTTP_${res.status}`, value);
      return value;
    },
    scoutStartJob: body => call('POST', `${base}/scout/jobs`, body),
    scoutGetJob: jobId => call('GET', `${base}/scout/jobs/${enc(jobId)}`),
    scoutReassignRef: (refId, placeId) => call('PATCH', `${base}/scout/refs/${enc(refId)}`, { placeId }),
    scoutDeleteRef: refId => call('DELETE', `${base}/scout/refs/${enc(refId)}`),
    asset: eid => call('GET', `${base}/entities/${enc(eid)}/asset`),
    drawAsset: (eid, req) => call('POST', `${base}/entities/${enc(eid)}/asset/versions`, req),
    assetVersion: (eid, vid, action) => call('POST', `${base}/entities/${enc(eid)}/asset/versions/${enc(vid)}/${action}`, {}),
    selectAsset: (eid, versionId) => call('PUT', `${base}/entities/${enc(eid)}/asset/selected`, { versionId }),
    judgeRules: () => call('POST', `${base}/rules/judge`, {}),
    runs: async () => {
      const page = await call<{ runs: { id: string; mode?: string; state: string }[] }>('GET', `/v1/kernel/dossiers/${enc(dossierId)}/runs`);
      // 内核列表的 mode 是 creative；本机记录启动时选择的具体角色，用于断线恢复。
      for (const mode of ['creative_advisor', 'creative_writer', 'creative_director', 'creative_companion']) {
        const id = localStorage.getItem(`creative-assistant:${dossierId}:${mode}`);
        const row = page.runs.find(r => r.id === id);
        if (row) row.mode = mode;
        else if (id) page.runs.push({ id, mode, state: 'unknown' });
      }
      return page;
    },
    runEvents: (id, after) => call('GET', `/v1/kernel/runs/${enc(id)}/events?after=${after}`),
    runState: id => call('GET', `/v1/kernel/runs/${enc(id)}`),
    load: version => call('GET', base + (version ? `?version=${version}` : '')),
    ops: (baseRevision: number, ops: CreativeOp[]) => call('POST', `${base}/ops`, { baseRevision, ops }),
    undoWorld: (req: string | UndoRequest, baseRevision?: number) => {
      const r: UndoRequest = typeof req === 'string' ? { undoToken: req } : req;
      const rev = r.baseRevision ?? baseRevision;
      return call<UndoWorldResult>('POST', `${base}/undo`, { ...(r.undoToken ? { undoToken: r.undoToken } : {}), ...(r.opIds?.length ? { opIds: r.opIds } : {}), ...(rev !== undefined ? { baseRevision: rev } : {}) });
    },
    tracks: (from, to, ids) => call('GET', `${base}/tracks?from=${Math.floor(from)}&to=${Math.ceil(to)}${ids?.length ? `&entityIds=${ids.map(enc).join(',')}` : ''}`),
    networkGeo: bbox => call('GET', `${base}/network/geojson${bbox ? `?bbox=${bbox.join(',')}` : ''}`),
    editsAt: t => call('GET', `${base}/edits/geojson?t=${Math.round(t)}`),
    check: () => call('POST', `${base}/check`, {}),
    importNetwork: req => call('POST', `${base}/network/import`, req),
    uploadAsset: (name, content) => call('POST', `${base}/assets`, { name, content, format: 'geojson' }),
    assetGeo: id => call('GET', `${base}/assets/${enc(id)}`),
    paintBasemap: note => call('POST', `${base}/basemap/paint`, note ? { note } : {}),
    placeMap: pid => call('GET', `${base}/places/${enc(pid)}/map`),
    conceptArt: (target, description, style) => call('POST', `${base}/map/concept-art`, { target, description, ...(style ? { style } : {}) }),
    selectArt: (target, artId) => call('POST', `${base}/map/select`, { target, artId }),
    saveVersion: summary => call('POST', `${base}/versions`, { summary }),
    version: n => call('GET', `${base}/versions/${n}`),
    draftDiff: () => call('GET', `${base}/versions/draft`),
    impact: (from, to) => call('GET', `${base}/impact?from=${from}&to=${to}`),
    impactScan: (from, to) => call('POST', `${base}/impact/scan`, { from, to }),
    effective: workId => call('GET', `${base}/works/${enc(workId)}/effective`),
    mapConfig: () => call('GET', '/v1/explore/map-config'),
    assetTree: (status) => call('GET', `${base}/asset-tree${status ? `?status=${status}` : ''}`),
    assetDetail: (assetId) => call('GET', `/v1/creative/assets/${enc(assetId)}`),
    setAssetCurrent: (assetId, versionId) => call('PUT', `/v1/creative/assets/${enc(assetId)}/current`, { versionId }),
    deleteAsset: (assetId, force) => call('DELETE', `/v1/creative/assets/${enc(assetId)}${force ? '?force=1' : ''}`),
    restoreAsset: (assetId) => call('POST', `/v1/creative/assets/${enc(assetId)}/restore`, {}),
    commands: (role = 'advisor') => call('GET', `/v1/kernel/commands?bench=creative&role=${role}`),
    subscribe(after, on, onGap) {
      const ctl = new AbortController();
      let stopped = false, last = after;
      (async () => {
        while (!stopped) {
          let quietSince = Date.now();
          try {
            const res = await readEventStream(`${base}/stream?after=${last}`, ctl.signal, last);
            const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
            let buf = '';
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              quietSince = Date.now();
              buf += value;
              let i;
              while ((i = buf.indexOf('\n\n')) >= 0) {
                const block = buf.slice(0, i); buf = buf.slice(i + 2);
                const data = block.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n');
                if (!data) continue;
                try {
                  const ev = JSON.parse(data) as CreativeStreamEvent & { dossierId?: string };
                  // seq 是全库自增（creative_event 的 bigserial），同一世界观里本来就不连续；
                  // 服务端按 after 从库里顺序补发，所以这里只按 seq 去重，断线由 after 续上。
                  if (typeof ev.seq !== 'number' || ev.seq <= last) continue;
                  last = ev.seq;
                  on(ev);
                } catch { /* 坏的一条跳过 */ }
              }
            }
          } catch { /* 断线：稍后重连 */ }
          if (stopped) break;
          // 断开超过 30 秒：漏掉的可能太多，让页面重取快照（契约 §7）
          if (Date.now() - quietSince > 30_000) onGap();
          await new Promise(r => setTimeout(r, 3000));
        }
      })();
      return () => { stopped = true; ctl.abort(); };
    },
  };
}
