/**
 * PRD 52 §2–4：真实地点群研采景与本地上传异步任务管理、短事务去重落库与人工改派/移除。
 */

import { randomUUID } from 'node:crypto';
import type { PlaceRefMedia, ScoutJobState, ScoutWorkerProgress } from '@reinlab/contracts';
import type { Database } from '../../db/database';
import { ApiFailure } from '../../api/errors';
import type { VisionConfig } from '../breakdown-vlm';
import { downloadVideo, type DownloadDeps } from '../download';
import { appendEvents } from '../events';
import { saveImage } from '../image/store';
import { loadWorld } from '../service';
import { classifyBatch, ScoutBudget, type ClassifyInputItem, type PlaceTarget } from './classify';
import {
  assertUploadValid,
  extractVideoBytesKeyframes,
  extractVideoKeyframes,
  normalizePhotoToJpeg,
  safeOriginName,
  type NormalizedFrame,
} from './media';
import {
  scoutSafeFetch,
  searchBilibiliVideos,
  searchBingImages,
  searchWikimediaImages,
  type ScoutCandidate,
  type ScoutWebDeps,
} from './web';

export type ScoutServiceDeps = {
  db: Database;
  vision?: VisionConfig | null;
  ffmpegPath?: string;
  download?: DownloadDeps;
  downloadFn?: typeof downloadVideo;
  web?: ScoutWebDeps;
};

type StoredScoutJob = ScoutJobState & {
  account: string;
  dossier: string;
  createdAt: number;
};

const SCOUT_JOBS = new Map<string, StoredScoutJob>();
const MAX_CONCURRENT_WORKERS = 3;
const DEFAULT_SCOUT_BUDGET_CNY = 1.5;

function cleanupOldJobs(): void {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  for (const [id, job] of SCOUT_JOBS) {
    if (job.createdAt < cutoff && (job.status === 'done' || job.status === 'partial' || job.status === 'failed')) {
      SCOUT_JOBS.delete(id);
    }
  }
}

export function getScoutJob(account: string, dossier: string, jobId: string): ScoutJobState | null {
  const job = SCOUT_JOBS.get(jobId);
  if (!job || job.account !== account || job.dossier !== dossier) return null;
  return {
    jobId: job.jobId,
    status: job.status,
    workers: job.workers.map((w) => ({ ...w })),
    costCny: { ...job.costCny },
    warnings: [...job.warnings],
  };
}

function addWarning(job: StoredScoutJob, msg: string): void {
  if (msg && !job.warnings.includes(msg)) job.warnings.push(msg);
}

function finalizeJobStatus(job: StoredScoutJob): void {
  const anyFailed = job.workers.some((w) => w.phase === 'failed');
  const anySuccess = job.workers.some((w) => w.matched + w.unmatched + w.duplicates > 0);
  if (!anyFailed && job.warnings.length === 0) job.status = 'done';
  else if (anyFailed && !anySuccess) job.status = 'failed';
  else if (anyFailed || job.warnings.length > 0) job.status = 'partial';
  else job.status = 'done';
}

type PendingCommit = {
  jpeg: Uint8Array;
  width: number;
  height: number;
  kind: 'photo' | 'video_frame';
  source: 'scout' | 'upload' | 'video_url';
  sourceUrl?: string;
  title?: string;
  originMediaName?: string;
  placeId: string | null;
  caption: string;
  angle?: string;
  lighting?: string;
  architectureNotes?: string;
};

/** 短事务锁定 world，按 fileId 内容散列去重后写入 place.refs / unmatched 并推送 creative.world。 */
async function commitClassifiedBatch(
  db: Database,
  account: string,
  dossier: string,
  items: PendingCommit[],
): Promise<{ matched: number; unmatched: number; duplicates: number }> {
  if (!items.length) return { matched: 0, unmatched: 0, duplicates: 0 };
  return db.withAccount(account, async (client) => {
    const savedList = [];
    for (const item of items) {
      const saved = await saveImage(client, {
        account,
        dossier,
        bytes: item.jpeg,
        mime: 'image/jpeg',
        width: item.width,
        height: item.height,
      });
      savedList.push({ item, fileId: saved.fileId });
    }

    const state = await loadWorld(client, account, dossier, { lock: true });
    const existingIds = new Set<string>();
    for (const e of state.document.entities) {
      if (e.kind === 'place' && e.place?.refs) {
        for (const r of e.place.refs) existingIds.add(r.fileId);
      }
    }
    for (const r of state.document.unmatched ?? []) existingIds.add(r.fileId);

    let matched = 0;
    let unmatched = 0;
    let duplicates = 0;
    const nowIso = new Date().toISOString();

    for (const { item, fileId } of savedList) {
      if (existingIds.has(fileId)) {
        duplicates += 1;
        continue;
      }
      existingIds.add(fileId);
      const ref: PlaceRefMedia = {
        id: `ref_${randomUUID().slice(0, 12)}`,
        fileId,
        kind: item.kind,
        source: item.source,
        ...(item.sourceUrl ? { sourceUrl: item.sourceUrl } : {}),
        ...(item.title ? { title: item.title } : {}),
        caption: item.caption,
        ...(item.angle ? { angle: item.angle } : {}),
        ...(item.lighting ? { lighting: item.lighting } : {}),
        ...(item.architectureNotes ? { architectureNotes: item.architectureNotes } : {}),
        width: item.width,
        height: item.height,
        createdAt: nowIso,
        ...(item.originMediaName ? { originMediaName: item.originMediaName } : {}),
      };
      const target = item.placeId
        ? state.document.entities.find((e) => e.id === item.placeId && e.kind === 'place' && e.place)
        : undefined;
      if (target && target.place) {
        target.place.refs = [...(target.place.refs ?? []), ref];
        matched += 1;
      } else {
        state.document.unmatched = [...(state.document.unmatched ?? []), ref];
        unmatched += 1;
      }
    }

    if (matched > 0 || unmatched > 0) {
      const revision = state.revision + 1;
      await client.query(
        'update creative_world set revision=$3, document=$4::jsonb, updated_at=now() where account_id=$1 and dossier_id=$2',
        [account, dossier, revision, JSON.stringify(state.document)],
      );
      await appendEvents(client, { account, dossier }, [
        { type: 'creative.world', data: { revision, reason: 'scout_refs_added', matched, unmatched } },
      ]);
    }
    return { matched, unmatched, duplicates };
  });
}

async function classifyAndCommit(
  deps: ScoutServiceDeps,
  job: StoredScoutJob,
  worker: ScoutWorkerProgress,
  budget: ScoutBudget,
  places: PlaceTarget[],
  frames: {
    frame: NormalizedFrame;
    source: 'scout' | 'upload' | 'video_url';
    sourceUrl?: string;
    title?: string;
    forcedPlaceId?: string;
    hintPlaceId?: string;
  }[],
): Promise<string | null> {
  if (!frames.length) return null;
  worker.phase = 'classifying';
  const placeVotes = new Map<string, number>();
  for (let i = 0; i < frames.length; i += 4) {
    const slice = frames.slice(i, i + 4);
    const input: ClassifyInputItem[] = slice.map((entry, idx) => ({
      index: idx,
      jpeg: entry.frame.jpeg,
      ...(entry.title ? { title: entry.title } : {}),
      originMediaName: entry.frame.originMediaName,
      ...(entry.forcedPlaceId ? { forcedPlaceId: entry.forcedPlaceId } : {}),
      ...(entry.hintPlaceId ? { hintPlaceId: entry.hintPlaceId } : {}),
    }));
    const { results, degradedReason } = await classifyBatch(input, places, {
      vision: deps.vision,
      budget,
    });
    job.costCny = budget.snapshot();
    if (degradedReason) addWarning(job, degradedReason);

    const toCommit: PendingCommit[] = slice.map((entry, idx) => {
      const cls = results[idx]!;
      if (cls.placeId) placeVotes.set(cls.placeId, (placeVotes.get(cls.placeId) ?? 0) + 1);
      return {
        jpeg: entry.frame.jpeg,
        width: entry.frame.width,
        height: entry.frame.height,
        kind: entry.frame.kind,
        source: entry.source,
        ...(entry.sourceUrl ? { sourceUrl: entry.sourceUrl } : {}),
        ...(entry.title ? { title: entry.title } : {}),
        originMediaName: entry.frame.originMediaName,
        placeId: cls.placeId,
        caption: cls.caption,
        ...(cls.angle ? { angle: cls.angle } : {}),
        ...(cls.lighting ? { lighting: cls.lighting } : {}),
        ...(cls.architectureNotes ? { architectureNotes: cls.architectureNotes } : {}),
      };
    });

    const stats = await commitClassifiedBatch(deps.db, job.account, job.dossier, toCommit);
    worker.matched += stats.matched;
    worker.unmatched += stats.unmatched;
    worker.duplicates += stats.duplicates;
  }
  let topPlaceId: string | null = null;
  let topVotes = 0;
  for (const [pid, count] of placeVotes) {
    if (count > topVotes) {
      topVotes = count;
      topPlaceId = pid;
    }
  }
  return topPlaceId;
}

export type UploadedScoutFile = {
  name: string;
  bytes: Uint8Array;
};

/** 入口 1：本地照片 / 自拍视频上传（先同步校验格式与大小，再交后台抽帧、归类、落库）。 */
export async function startScoutUploadJob(
  deps: ScoutServiceDeps,
  input: {
    account: string;
    dossier: string;
    files: UploadedScoutFile[];
    targetPlaceId?: string | null;
    maxCostCny?: number;
  },
): Promise<{ jobId: string; job: ScoutJobState }> {
  cleanupOldJobs();
  if (!input.files.length) {
    throw new ApiFailure('INVALID_INPUT', 400, '请至少上传一张照片或一段视频。');
  }
  const validated = input.files.map((f) => ({
    name: safeOriginName(f.name),
    bytes: f.bytes,
    detected: assertUploadValid(f.bytes, f.name),
  }));

  const world = await deps.db.withAccount(input.account, (client) => loadWorld(client, input.account, input.dossier));
  const places: PlaceTarget[] = world.document.entities
    .filter((e) => e.kind === 'place' && e.place)
    .map((e) => ({ id: e.id, name: e.name, aliases: e.aliases ?? [], summary: e.summary ?? '' }));

  const forcedPlaceId = input.targetPlaceId ? input.targetPlaceId.trim() : null;
  if (forcedPlaceId && !places.some((p) => p.id === forcedPlaceId)) {
    throw new ApiFailure('INVALID_INPUT', 400, '指定的目标地点不存在于当前档案。');
  }

  const jobId = randomUUID();
  const maxCost =
    typeof input.maxCostCny === 'number' && Number.isFinite(input.maxCostCny) && input.maxCostCny >= 0
      ? input.maxCostCny
      : DEFAULT_SCOUT_BUDGET_CNY;
  const workers: ScoutWorkerProgress[] = validated.map((v) => ({
    ...(forcedPlaceId ? { placeId: forcedPlaceId } : {}),
    name: v.name,
    phase: 'queued',
    collected: 0,
    matched: 0,
    unmatched: 0,
    duplicates: 0,
  }));
  const job: StoredScoutJob = {
    jobId,
    account: input.account,
    dossier: input.dossier,
    createdAt: Date.now(),
    status: 'running',
    workers,
    costCny: { value: 0, known: true },
    warnings: [],
  };
  SCOUT_JOBS.set(jobId, job);

  const budget = new ScoutBudget(maxCost);
  void (async () => {
    for (let i = 0; i < validated.length; i += 1) {
      const item = validated[i]!;
      const worker = workers[i]!;
      try {
        worker.phase = 'extracting';
        const frames: NormalizedFrame[] =
          item.detected.mediaKind === 'photo'
            ? [await normalizePhotoToJpeg(item.bytes, item.name, 'photo')]
            : await extractVideoBytesKeyframes(item.bytes, item.name, item.detected.ext, {
                ...(deps.ffmpegPath ? { ffmpegPath: deps.ffmpegPath } : {}),
              });
        worker.collected = frames.length;
        if (!frames.length) {
          worker.phase = 'failed';
          worker.error = `「${item.name}」未能解码出有效画面。`;
          addWarning(job, worker.error);
          continue;
        }
        const dominantPlaceId = await classifyAndCommit(
          deps,
          job,
          worker,
          budget,
          places,
          frames.map((frame) => ({
            frame,
            source: 'upload',
            ...(forcedPlaceId ? { forcedPlaceId } : {}),
          })),
        );
        // 上传的是视频时，同时把原始完整 MP4 落库为 kind='video' 挂到对应地点，供 3D 建景全视频解析使用
        const videoPlaceId = forcedPlaceId ?? dominantPlaceId;
        if (item.detected.mediaKind === 'video' && item.bytes.byteLength <= 80 * 1024 * 1024) {
          try {
            const poster = frames[0]!;
            const videoMime = item.detected.ext === '.webm' ? 'video/webm' : 'video/mp4';
            await deps.db.withAccount(job.account, async (client) => {
              const savedVid = await saveImage(client, {
                account: job.account,
                dossier: job.dossier,
                bytes: item.bytes,
                mime: videoMime,
                width: poster.width,
                height: poster.height,
              });
              const savedPoster = await saveImage(client, {
                account: job.account,
                dossier: job.dossier,
                bytes: poster.jpeg,
                mime: 'image/jpeg',
                width: poster.width,
                height: poster.height,
              });
              const state = await loadWorld(client, job.account, job.dossier, { lock: true });
              const existing = new Set<string>();
              for (const e of state.document.entities) {
                for (const r of e.place?.refs ?? []) existing.add(r.fileId);
              }
              for (const r of state.document.unmatched ?? []) existing.add(r.fileId);
              if (existing.has(savedVid.fileId)) return;
              const vidRef: PlaceRefMedia = {
                id: `ref_${randomUUID().slice(0, 12)}`,
                fileId: savedVid.fileId,
                url: savedVid.url,
                kind: 'video',
                source: 'upload',
                posterFileId: savedPoster.fileId,
                posterUrl: savedPoster.url,
                title: item.name.replace(/\.[^.]+$/, ''),
                caption: `实拍完整视频：${item.name.replace(/\.[^.]+$/, '')}`,
                width: poster.width,
                height: poster.height,
                createdAt: new Date().toISOString(),
                originMediaName: item.name,
              };
              const target = videoPlaceId
                ? state.document.entities.find((e) => e.id === videoPlaceId && e.kind === 'place' && e.place)
                : undefined;
              if (target && target.place) {
                target.place.refs = [...(target.place.refs ?? []), vidRef];
              } else {
                state.document.unmatched = [...(state.document.unmatched ?? []), vidRef];
              }
              const revision = state.revision + 1;
              await client.query(
                'update creative_world set revision=$3, document=$4::jsonb, updated_at=now() where account_id=$1 and dossier_id=$2',
                [job.account, job.dossier, revision, JSON.stringify(state.document)],
              );
              await appendEvents(client, { account: job.account, dossier: job.dossier }, [
                { type: 'creative.world', data: { revision, reason: 'scout_video_ref_added', matched: target ? 1 : 0, unmatched: target ? 0 : 1 } },
              ]);
            });
          } catch {
            // 原始视频附加失败不影响已入库的关键帧
          }
        }
        worker.phase = 'done';
      } catch (err) {
        worker.phase = 'failed';
        worker.error = `「${item.name}」处理失败：${String((err as Error)?.message ?? err).slice(0, 120)}`;
        addWarning(job, worker.error);
      }
    }
    job.costCny = budget.snapshot();
    finalizeJobStatus(job);
  })();

  return { jobId, job: getScoutJob(input.account, input.dossier, jobId)! };
}

/** 入口 2：派群研采景（按地点并发 ≤3 个 worker 查公开图/视频，抽帧 + VLM 归类 + 短事务去重入库）。 */
export async function startScoutWebJob(
  deps: ScoutServiceDeps,
  input: {
    account: string;
    dossier: string;
    query?: string;
    placeIds?: string[];
    includeVideo?: boolean;
    videoUrls?: string[];
    maxImagesPerPlace?: number;
    maxCostCny?: number;
  },
): Promise<{ jobId: string; job: ScoutJobState }> {
  cleanupOldJobs();
  const world = await deps.db.withAccount(input.account, (client) => loadWorld(client, input.account, input.dossier));
  const allPlaces: PlaceTarget[] = world.document.entities
    .filter((e) => e.kind === 'place' && e.place)
    .map((e) => ({ id: e.id, name: e.name, aliases: e.aliases ?? [], summary: e.summary ?? '' }));

  const uniquePlaceIds = input.placeIds?.length ? [...new Set(input.placeIds)] : null;
  const targetPlaces = uniquePlaceIds
    ? allPlaces.filter((p) => uniquePlaceIds.includes(p.id))
    : allPlaces;
  if (uniquePlaceIds && targetPlaces.length !== uniquePlaceIds.length) {
    throw new ApiFailure('INVALID_INPUT', 400, 'placeIds 中包含不存在于当前档案的地点 ID。');
  }
  const explicitVideos = [...new Set((input.videoUrls ?? []).map((u) => u.trim()).filter((u) => /^https?:\/\//i.test(u)))];
  if (!targetPlaces.length && !explicitVideos.length) {
    throw new ApiFailure('INVALID_INPUT', 400, '当前档案还没有可采集的地点，请先建地点或粘贴视频链接。');
  }

  const maxPerPlace = Math.max(1, Math.min(20, input.maxImagesPerPlace ?? 6));
  const maxCost =
    typeof input.maxCostCny === 'number' && Number.isFinite(input.maxCostCny) && input.maxCostCny >= 0
      ? input.maxCostCny
      : DEFAULT_SCOUT_BUDGET_CNY;
  const baseQuery = (input.query?.trim() || world.document.title || '').trim();

  const workers: ScoutWorkerProgress[] = [
    ...targetPlaces.map((p) => ({
      placeId: p.id,
      name: p.name,
      phase: 'queued' as const,
      collected: 0,
      matched: 0,
      unmatched: 0,
      duplicates: 0,
    })),
    ...explicitVideos.map((u, idx) => ({
      name: `粘贴视频 #${idx + 1}`,
      phase: 'queued' as const,
      collected: 0,
      matched: 0,
      unmatched: 0,
      duplicates: 0,
    })),
  ];

  const jobId = randomUUID();
  const job: StoredScoutJob = {
    jobId,
    account: input.account,
    dossier: input.dossier,
    createdAt: Date.now(),
    status: 'running',
    workers,
    costCny: { value: 0, known: true },
    warnings: [],
  };
  SCOUT_JOBS.set(jobId, job);

  const budget = new ScoutBudget(maxCost);
  const runTasks: (() => Promise<void>)[] = [];

  // 每个地点一个 worker
  for (let i = 0; i < targetPlaces.length; i += 1) {
    const place = targetPlaces[i]!;
    const worker = workers[i]!;
    runTasks.push(async () => {
      try {
        worker.phase = 'searching';
        const q = [baseQuery, place.name].filter(Boolean).join(' ').trim();
        const [wikiRes, bingRes] = await Promise.allSettled([
          searchWikimediaImages(q, Math.min(8, maxPerPlace), deps.web),
          searchBingImages(q, Math.min(12, maxPerPlace + 2), deps.web),
        ]);
        const candidates: ScoutCandidate[] = [];
        const seenUrl = new Set<string>();
        for (const r of [bingRes, wikiRes]) {
          if (r.status === 'fulfilled') {
            for (const c of r.value) {
              if (!seenUrl.has(c.imageUrl)) {
                seenUrl.add(c.imageUrl);
                candidates.push(c);
              }
            }
          } else {
            addWarning(job, `「${place.name}」部分检索源失败：${String((r.reason as Error)?.message ?? r.reason).slice(0, 80)}`);
          }
        }

        worker.phase = 'downloading';
        const collected: {
          frame: NormalizedFrame;
          source: 'scout' | 'video_url';
          sourceUrl?: string;
          title?: string;
          hintPlaceId?: string;
        }[] = [];

        for (const cand of candidates) {
          if (collected.length >= maxPerPlace) break;
          try {
            const fetched = await scoutSafeFetch(cand.imageUrl, {
              ...(deps.web ?? {}),
              timeoutMs: 12_000,
              maxBytes: 20 * 1024 * 1024,
              accept: 'image/*',
            });
            const norm = await normalizePhotoToJpeg(fetched.bytes, cand.title || place.name, 'photo');
            if (norm.width < 280 || norm.height < 180) continue;
            collected.push({
              frame: norm,
              source: 'scout',
              sourceUrl: cand.sourceUrl,
              title: cand.title || place.name,
              hintPlaceId: place.id,
            });
            worker.collected = collected.length;
          } catch {
            /* 单张原图拉取失败跳过继续 */
          }
        }

        // 可选视频检索（仅 includeVideo=true 且仍有剩余额度）
        if (input.includeVideo && collected.length < maxPerPlace) {
          const dlFn = deps.downloadFn ?? downloadVideo;
          const dlDeps = deps.download;
          if (dlDeps || deps.downloadFn) {
            try {
              const vids = await searchBilibiliVideos(q, 1, deps.web);
              for (const v of vids) {
                if (collected.length >= maxPerPlace) break;
                worker.phase = 'extracting';
                const downloaded = await dlFn(dlDeps ?? {}, { url: v.url, from: '0', to: '30', note: v.title, skipBreakdown: true });
                if (!downloaded.path) continue;
                const remain = maxPerPlace - collected.length;
                const vFrames = await extractVideoKeyframes(downloaded.path, downloaded.name || v.title, {
                  ...(deps.ffmpegPath ? { ffmpegPath: deps.ffmpegPath } : {}),
                  maxFrames: Math.min(4, remain),
                });
                for (const vf of vFrames) {
                  collected.push({
                    frame: vf,
                    source: 'scout',
                    sourceUrl: v.url,
                    title: v.title,
                    hintPlaceId: place.id,
                  });
                }
                worker.collected = collected.length;
              }
            } catch (err) {
              addWarning(job, `「${place.name}」公开视频采帧跳过：${String((err as Error)?.message ?? err).slice(0, 80)}`);
            }
          }
        }

        if (!collected.length) {
          worker.phase = 'done';
          addWarning(job, `「${place.name}」未采集到可用公开图片（可手动上传照片或调整关键词）。`);
          return;
        }
        await classifyAndCommit(deps, job, worker, budget, allPlaces, collected);
        worker.phase = 'done';
      } catch (err) {
        worker.phase = 'failed';
        worker.error = String((err as Error)?.message ?? err).slice(0, 120);
        addWarning(job, `「${place.name}」采景失败：${worker.error}`);
      }
    });
  }

  // 显式粘贴的视频链接（全任务只处理一次，source='video_url'）
  for (let j = 0; j < explicitVideos.length; j += 1) {
    const videoUrl = explicitVideos[j]!;
    const worker = workers[targetPlaces.length + j]!;
    runTasks.push(async () => {
      try {
        const dlFn = deps.downloadFn ?? downloadVideo;
        const dlDeps = deps.download;
        if (!dlDeps && !deps.downloadFn) {
          worker.phase = 'failed';
          worker.error = '本机未配置视频下载器（yt-dlp），请直接上传本地视频文件。';
          addWarning(job, worker.error);
          return;
        }
        worker.phase = 'downloading';
        const downloaded = await dlFn(dlDeps ?? {}, { url: videoUrl, from: '0', to: '45', note: 'scout-video', skipBreakdown: true });
        if (!downloaded.path) {
          worker.phase = 'failed';
          worker.error = '视频下载器未返回本地文件路径，请直接上传本地视频。';
          addWarning(job, worker.error);
          return;
        }
        worker.phase = 'extracting';
        const frames = await extractVideoKeyframes(downloaded.path, downloaded.name || videoUrl, {
          ...(deps.ffmpegPath ? { ffmpegPath: deps.ffmpegPath } : {}),
          maxFrames: 8,
        });
        worker.collected = frames.length;
        await classifyAndCommit(
          deps,
          job,
          worker,
          budget,
          allPlaces,
          frames.map((frame) => ({
            frame,
            source: 'video_url',
            sourceUrl: videoUrl,
            title: downloaded.title || downloaded.name,
          })),
        );
        worker.phase = 'done';
      } catch (err) {
        worker.phase = 'failed';
        worker.error = `粘贴视频处理失败：${String((err as Error)?.message ?? err).slice(0, 120)}`;
        addWarning(job, worker.error);
      }
    });
  }

  // 有界并发队列（最多同时 3 个 worker）
  void (async () => {
    let cursor = 0;
    const runners = Array.from({ length: Math.min(MAX_CONCURRENT_WORKERS, runTasks.length) }, async () => {
      while (cursor < runTasks.length) {
        const idx = cursor++;
        await runTasks[idx]!();
      }
    });
    await Promise.all(runners);
    job.costCny = budget.snapshot();
    finalizeJobStatus(job);
  })();

  return { jobId, job: getScoutJob(input.account, input.dossier, jobId)! };
}

/** 人工改派参考图归属地点（支持从 unmatched 移入地点、地点间移动或移回 unmatched）。 */
export async function reassignScoutRef(
  db: Database,
  input: { account: string; dossier: string; refId: string; placeId: string | null },
): Promise<{ ref: PlaceRefMedia; placeId: string | null; revision: number }> {
  return db.withAccount(input.account, async (client) => {
    const state = await loadWorld(client, input.account, input.dossier, { lock: true });
    const targetEntity =
      input.placeId !== null
        ? state.document.entities.find((e) => e.id === input.placeId && e.kind === 'place' && e.place)
        : null;
    if (input.placeId !== null && !targetEntity) {
      throw new ApiFailure('INVALID_INPUT', 400, '目标地点不存在于当前档案。');
    }

    let found: PlaceRefMedia | null = null;
    let sourcePlaceId: string | null = null;

    const uIdx = (state.document.unmatched ?? []).findIndex((r) => r.id === input.refId);
    if (uIdx >= 0) {
      found = state.document.unmatched![uIdx]!;
      sourcePlaceId = null;
    } else {
      for (const e of state.document.entities) {
        if (e.kind !== 'place' || !e.place?.refs) continue;
        const idx = e.place.refs.findIndex((r) => r.id === input.refId);
        if (idx >= 0) {
          found = e.place.refs[idx]!;
          sourcePlaceId = e.id;
          break;
        }
      }
    }
    if (!found) {
      throw new ApiFailure('REF_NOT_FOUND', 404, '这条实景参考图不存在或已移除。');
    }
    // 移到原地：幂等返回
    if (sourcePlaceId === input.placeId) {
      return {
        ref: { ...found, url: `/v1/creative/assets/files/${found.fileId}` },
        placeId: input.placeId,
        revision: state.revision,
      };
    }

    // 从原处移除
    if (sourcePlaceId === null) {
      state.document.unmatched = (state.document.unmatched ?? []).filter((r) => r.id !== input.refId);
    } else {
      const src = state.document.entities.find((e) => e.id === sourcePlaceId);
      if (src?.place?.refs) src.place.refs = src.place.refs.filter((r) => r.id !== input.refId);
    }

    // 追加到目标
    if (targetEntity && targetEntity.place) {
      targetEntity.place.refs = [...(targetEntity.place.refs ?? []), found];
    } else {
      state.document.unmatched = [...(state.document.unmatched ?? []), found];
    }

    const revision = state.revision + 1;
    await client.query(
      'update creative_world set revision=$3, document=$4::jsonb, updated_at=now() where account_id=$1 and dossier_id=$2',
      [input.account, input.dossier, revision, JSON.stringify(state.document)],
    );
    await appendEvents(client, { account: input.account, dossier: input.dossier }, [
      { type: 'creative.world', data: { revision, reason: 'scout_ref_reassigned', refId: input.refId, placeId: input.placeId } },
    ]);
    return {
      ref: { ...found, url: `/v1/creative/assets/files/${found.fileId}` },
      placeId: input.placeId,
      revision,
    };
  });
}

/** 仅解除参考图引用，不删除共享文件记录。 */
export async function deleteScoutRef(
  db: Database,
  input: { account: string; dossier: string; refId: string },
): Promise<{ ok: true; revision: number }> {
  return db.withAccount(input.account, async (client) => {
    const state = await loadWorld(client, input.account, input.dossier, { lock: true });
    let removed = false;
    if (state.document.unmatched?.some((r) => r.id === input.refId)) {
      state.document.unmatched = state.document.unmatched.filter((r) => r.id !== input.refId);
      removed = true;
    } else {
      for (const e of state.document.entities) {
        if (e.kind === 'place' && e.place?.refs?.some((r) => r.id === input.refId)) {
          e.place.refs = e.place.refs.filter((r) => r.id !== input.refId);
          removed = true;
          break;
        }
      }
    }
    if (!removed) {
      throw new ApiFailure('REF_NOT_FOUND', 404, '这条实景参考图不存在或已移除。');
    }
    const revision = state.revision + 1;
    await client.query(
      'update creative_world set revision=$3, document=$4::jsonb, updated_at=now() where account_id=$1 and dossier_id=$2',
      [input.account, input.dossier, revision, JSON.stringify(state.document)],
    );
    await appendEvents(client, { account: input.account, dossier: input.dossier }, [
      { type: 'creative.world', data: { revision, reason: 'scout_ref_deleted', refId: input.refId } },
    ]);
    return { ok: true, revision };
  });
}
