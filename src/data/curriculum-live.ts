import { request, requestBinary } from './research-live';

export interface TtsAudioResult {
  blob: Blob;
  url: string;
  engine: string;
}

export interface LiveCurriculumAdapter {
  readonly dossierId: string;
  health(): Promise<any>;
  setModel(id: string): Promise<any>;
  get(): Promise<any>;
  rawApi(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', legacyOrV1Path: string, body?: unknown): Promise<any>;
  tts(text: string, voice: string): Promise<TtsAudioResult>;
  prefetchTts(text: string, voice: string): void;
  katexAssetUrl(relPath: string): string;
  dispose(): void;
}

/**
 * 将 demo 相对路径或 `/v1/curriculum/...` 统一映射到控制面 `/v1/curriculum/...`。
 * 注意：`request()` 会自动在前面拼上 `/backend`。
 */
export function mapCurriculumPath(dossierId: string, path: string): string {
  if (path.startsWith('/v1/curriculum/')) return path;
  if (path === '/api/health') return '/v1/curriculum/health';
  if (path === '/api/model') return '/v1/curriculum/model';
  if (path.startsWith('/api/preview/')) return `/v1/curriculum/${path.slice('/api/'.length)}`;
  const projMatch = path.match(/^\/api\/projects\/([^/?#]+)(\/.*)?(\?.*)?$/);
  if (projMatch) {
    const rest = projMatch[2] ?? '';
    const qs = projMatch[3] ?? '';
    return `/v1/curriculum/dossiers/${encodeURIComponent(dossierId)}${rest}${qs}`;
  }
  if (path.startsWith('/api/')) return `/v1/curriculum/${path.slice('/api/'.length)}`;
  return path;
}

export function createLiveCurriculumAdapter(dossierId: string): LiveCurriculumAdapter {
  const ttsCache = new Map<string, Promise<TtsAudioResult>>();
  const createdUrls = new Set<string>();
  let epoch = 0;

  async function fetchTts(text: string, voice: string): Promise<TtsAudioResult> {
    const key = `${voice}\u0000${text}`;
    const cached = ttsCache.get(key);
    if (cached) return cached;
    const myEpoch = epoch;
    const p = requestBinary('POST', '/v1/curriculum/tts', { text, voice })
      .then(({ blob, headers }) => {
        if (myEpoch !== epoch) throw new Error('DISPOSED');
        const url = URL.createObjectURL(blob);
        createdUrls.add(url);
        const engine = headers.get('x-tts-engine') || headers.get('X-TTS-Engine') || 'mimo-v2.5-tts';
        return { blob, url, engine };
      })
      .catch((err) => {
        ttsCache.delete(key);
        throw err;
      });
    ttsCache.set(key, p);
    return p;
  }

  return {
    dossierId,
    health: () => request('GET', '/v1/curriculum/health'),
    setModel: (id: string) => request('PUT', '/v1/curriculum/model', { id }),
    get: () => request('GET', `/v1/curriculum/dossiers/${encodeURIComponent(dossierId)}`),
    rawApi: (method, path, body) => request(method, mapCurriculumPath(dossierId, path), body),
    tts: (text, voice) => fetchTts(text, voice),
    prefetchTts: (text, voice) => {
      if (!text) return;
      void fetchTts(text, voice).catch(() => {});
    },
    katexAssetUrl: (relPath: string) => `/backend/v1/curriculum/katex/${relPath.replace(/^\/+/, '')}`,
    dispose: () => {
      epoch++;
      for (const u of createdUrls) {
        try { URL.revokeObjectURL(u); } catch {}
      }
      createdUrls.clear();
      ttsCache.clear();
    },
  };
}
