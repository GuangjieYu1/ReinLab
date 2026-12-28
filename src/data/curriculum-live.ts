import { request, requestBinary } from './research-live';

export type CognitiveTier =
  | 'k12_junior'
  | 'k12_senior'
  | 'general_zero'
  | 'undergrad'
  | 'practitioner'
  | 'researcher';

export type MathCeiling =
  | 'arithmetic'
  | 'basic_algebra'
  | 'high_school'
  | 'undergrad'
  | 'advanced';

export type ExplanationStyle =
  | 'concrete_first'
  | 'example_first'
  | 'formal_first';

export interface CognitiveProfileDto {
  tier: CognitiveTier;
  source: 'explicit' | 'inferred' | 'legacy';
  confidence: number;
  confirmed: boolean;
  mathCeiling: MathCeiling;
  allowedNotation: string[];
  deferredTerms: string[];
  analogyDomains: string[];
  explanationStyle: ExplanationStyle;
  knownConceptIds: string[];
  learningGoal: string;
  version: number;
  updatedAt?: string;
}

export const COGNITIVE_TIER_OPTIONS: Array<{
  value: CognitiveTier;
  label: string;
  ceiling: MathCeiling;
  style: ExplanationStyle;
}> = [
  { value: 'k12_junior', label: '初中阶段', ceiling: 'basic_algebra', style: 'concrete_first' },
  { value: 'k12_senior', label: '高中阶段', ceiling: 'high_school', style: 'example_first' },
  { value: 'general_zero', label: '零基础通识', ceiling: 'arithmetic', style: 'concrete_first' },
  { value: 'undergrad', label: '大学本科', ceiling: 'undergrad', style: 'example_first' },
  { value: 'practitioner', label: '工程实战', ceiling: 'high_school', style: 'example_first' },
  { value: 'researcher', label: '研究进阶', ceiling: 'advanced', style: 'formal_first' },
];

export const MATH_CEILING_LABELS: Record<MathCeiling, string> = {
  arithmetic: '算术与直觉',
  basic_algebra: '基础代数',
  high_school: '高中数学',
  undergrad: '大学高数/线代',
  advanced: '高等抽象数学',
};

export const EXPLANATION_STYLE_LABELS: Record<ExplanationStyle, string> = {
  concrete_first: '先具象动手，再抽象概念',
  example_first: '先典型例题，再归纳规律',
  formal_first: '先严格定义，再推导应用',
};

export interface VisualBlueprintDto {
  id: string;
  conceptIds: string[];
  required: boolean;
  visualMetaphor: string;
  objective: string;
  controls: string[];
  observable: string;
  predict: string;
  observe: string;
  explain: string;
  invariants: string[];
}

export interface ClassroomQualityDto {
  interactiveRequired: boolean;
  interactiveSource: 'native' | 'factory' | 'none';
  warnings: string[];
  unsupportedElements: string[];
  fallbackSceneIds: string[];
  repaired?: boolean;
  checkedAt: string;
  version: number;
}

export type MaterialOrigin = 'user_upload' | 'gap_swarm' | 'discovery';

export interface ConceptGraphSummaryDto {
  version: number;
  analyzedAt: string;
  sourceIds: string[];
  concepts: Array<{ id: string; name: string; description: string; evidence: Array<{ materialId: string; chunkId?: string; locator: string }> }>;
  dependencyEdges: Array<{ from: string; to: string; kind: 'required' | 'helpful'; reason: string }>;
  hiddenPrerequisites: Array<{ conceptId: string; name: string; requiredBy: string[]; evidence: string[]; confidence: number }>;
  targetCompetencies: Array<{ id: string; description: string; conceptIds: string[] }>;
  partial?: boolean;
  coverageNote?: string;
}

export interface GapDiagnosisItemDto {
  conceptId: string;
  name: string;
  level: 'solid' | 'shaky' | 'missing' | 'unverified';
  reason: string;
  evidenceRound?: number;
  selectedForSwarm: boolean;
}

export interface GapDiagnosisStateDto {
  graphVersion: number;
  rounds: number;
  active: boolean;
  completed: boolean;
  goal: string;
  items: GapDiagnosisItemDto[];
  useSwarmForGaps: boolean;
  updatedAt: string;
}

export type MasteryPolicy = 'legacy' | 'dual_gate';
export type MasteryPhase =
  | 'learning'
  | 'teachback'
  | 'exam_ready'
  | 'exam_active'
  | 'remediation'
  | 'mastered';

export interface MasteryStateDto {
  policy: MasteryPolicy;
  phase: MasteryPhase;
  teachbackPassed: boolean;
  practicalPassed: boolean;
  weakConceptIds: string[];
  activePatchId?: string;
  closedBookExamId?: string;
  updatedAt?: string;
}

export interface RemediationPatchDto {
  id: string;
  nodeId: string;
  source: 'teachback' | 'practical';
  failedConceptIds: string[];
  errorTypes: string[];
  lessonNos: string[];
  explanation: string;
  example: string;
  exercise: string;
  materialIds: string[];
  status: 'awaiting_material' | 'ready' | 'studying' | 'retest_ready' | 'resolved';
  lastAnswer?: string;
  lastFeedback?: string;
  createdAt: string;
  resolvedAt?: string;
}

export interface TtsAudioResult {
  blob: Blob;
  url: string;
  engine: string;
}

export interface TutorStreamHandlers {
  onProse?: (text: string) => void;
  onWbStart?: (info: { title: string; reason: string }) => void;
  onWbPatch?: (whiteboard: any) => void;
}

export interface AnatomyProgressInfo {
  stage: 'metaphor' | 'geometry' | 'interactive' | 'sanitize';
  label: string;
  pct: number;
  chars: number;
  title?: string;
  metaphor?: string;
}

export interface GameProgressInfo {
  stage: 'design' | 'stage' | 'loop' | 'verify';
  label: string;
  pct: number;
  chars: number;
  title?: string;
  mechanic?: string;
}

export interface LiveCurriculumAdapter {
  readonly dossierId: string;
  health(): Promise<any>;
  setModel(id: string): Promise<any>;
  get(): Promise<any>;
  rawApi(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', legacyOrV1Path: string, body?: unknown): Promise<any>;
  tutorStream(nodeId: string, body: Record<string, unknown>, handlers: TutorStreamHandlers): Promise<any>;
  anatomyStream(
    nodeId: string,
    body: Record<string, unknown>,
    handlers: { onProgress?: (info: AnatomyProgressInfo) => void },
  ): Promise<any>;
  gameStream(
    nodeId: string,
    body: Record<string, unknown>,
    handlers: { onProgress?: (info: GameProgressInfo) => void },
  ): Promise<any>;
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

  async function tutorStream(
    nodeId: string,
    body: Record<string, unknown>,
    handlers: TutorStreamHandlers,
  ): Promise<any> {
    const opId =
      typeof body.opId === 'string' && body.opId
        ? body.opId
        : `tutor_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const url = `/backend/v1/curriculum/dossiers/${encodeURIComponent(dossierId)}/nodes/${encodeURIComponent(nodeId)}/tutor/stream`;
    const res = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'content-type': 'application/json',
        'X-ReinLab-CSRF': '1',
        'Idempotency-Key': opId,
      },
      body: JSON.stringify({ ...body, opId }),
    });
    if (!res.ok || !res.body) {
      let msg = `请求失败（${res.status}）`;
      try {
        const errJson = await res.json();
        if (errJson?.message) msg = errJson.message;
      } catch { /* ignore */ }
      throw new Error(msg);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let finalResult: any = null;
    let streamError: string | null = null;

    const dispatchBlock = (block: string) => {
      const lines = block.split(/\r?\n/);
      let event = 'message';
      const dataLines: string[] = [];
      for (const rawLine of lines) {
        if (!rawLine || rawLine.startsWith(':')) continue;
        if (rawLine.startsWith('event:')) event = rawLine.slice(6).trim();
        else if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).trim());
      }
      if (!dataLines.length) return;
      let parsed: any;
      try {
        parsed = JSON.parse(dataLines.join('\n'));
      } catch {
        return;
      }
      if (event === 'prose' && typeof parsed?.text === 'string') {
        handlers.onProse?.(parsed.text);
      } else if (event === 'wb_start') {
        handlers.onWbStart?.({
          title: String(parsed?.title || '导师正在绘制白板…'),
          reason: String(parsed?.reason || ''),
        });
      } else if (event === 'wb_patch' && parsed?.whiteboard) {
        handlers.onWbPatch?.(parsed.whiteboard);
      } else if (event === 'done') {
        finalResult = parsed;
      } else if (event === 'error') {
        streamError = String(parsed?.message || '伴学响应失败');
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (value) {
        buf += decoder.decode(value, { stream: !done });
        let sep = buf.indexOf('\n\n');
        while (sep !== -1) {
          dispatchBlock(buf.slice(0, sep));
          buf = buf.slice(sep + 2);
          sep = buf.indexOf('\n\n');
        }
      }
      if (done) break;
    }
    if (buf.trim()) dispatchBlock(buf);
    if (streamError) throw new Error(streamError);
    if (!finalResult) throw new Error('伴学流意外中断，请重试。');
    return finalResult;
  }

  async function anatomyStream(
    nodeId: string,
    body: Record<string, unknown>,
    handlers: { onProgress?: (info: AnatomyProgressInfo) => void },
  ): Promise<any> {
    const url = `/backend/v1/curriculum/dossiers/${encodeURIComponent(dossierId)}/nodes/${encodeURIComponent(nodeId)}/anatomy/stream`;
    const res = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'content-type': 'application/json',
        'X-ReinLab-CSRF': '1',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok || !res.body) {
      let msg = `原理机生成失败（${res.status}）`;
      try {
        const errJson = await res.json();
        if (errJson?.message) msg = errJson.message;
      } catch { /* ignore */ }
      throw new Error(msg);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let finalResult: any = null;
    let streamError: string | null = null;

    const dispatchBlock = (block: string) => {
      const lines = block.split(/\r?\n/);
      let event = 'message';
      const dataLines: string[] = [];
      for (const rawLine of lines) {
        if (!rawLine || rawLine.startsWith(':')) continue;
        if (rawLine.startsWith('event:')) event = rawLine.slice(6).trim();
        else if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).trim());
      }
      if (!dataLines.length) return;
      let parsed: any;
      try {
        parsed = JSON.parse(dataLines.join('\n'));
      } catch {
        return;
      }
      if (event === 'progress' && parsed) handlers.onProgress?.(parsed);
      else if (event === 'done') finalResult = parsed;
      else if (event === 'error') streamError = String(parsed?.message || '原理剖面机生成失败');
    };

    while (true) {
      const { value, done } = await reader.read();
      if (value) {
        buf += decoder.decode(value, { stream: !done });
        let sep = buf.indexOf('\n\n');
        while (sep !== -1) {
          dispatchBlock(buf.slice(0, sep));
          buf = buf.slice(sep + 2);
          sep = buf.indexOf('\n\n');
        }
      }
      if (done) break;
    }
    if (buf.trim()) dispatchBlock(buf);
    if (streamError) throw new Error(streamError);
    if (!finalResult) throw new Error('原理剖面机流中断，请重试。');
    return finalResult;
  }

  async function gameStream(
    nodeId: string,
    body: Record<string, unknown>,
    handlers: { onProgress?: (info: GameProgressInfo) => void },
  ): Promise<any> {
    const url = `/backend/v1/curriculum/dossiers/${encodeURIComponent(dossierId)}/nodes/${encodeURIComponent(nodeId)}/game/stream`;
    const res = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'content-type': 'application/json',
        'X-ReinLab-CSRF': '1',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok || !res.body) {
      let msg = `实战关卡生成失败（${res.status}）`;
      try {
        const errJson = await res.json();
        if (errJson?.message) msg = errJson.message;
      } catch { /* ignore */ }
      throw new Error(msg);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let finalResult: any = null;
    let streamError: string | null = null;

    const dispatchBlock = (block: string) => {
      const lines = block.split(/\r?\n/);
      let event = 'message';
      const dataLines: string[] = [];
      for (const rawLine of lines) {
        if (!rawLine || rawLine.startsWith(':')) continue;
        if (rawLine.startsWith('event:')) event = rawLine.slice(6).trim();
        else if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).trim());
      }
      if (!dataLines.length) return;
      let parsed: any;
      try {
        parsed = JSON.parse(dataLines.join('\n'));
      } catch {
        return;
      }
      if (event === 'progress' && parsed) handlers.onProgress?.(parsed);
      else if (event === 'done') finalResult = parsed;
      else if (event === 'error') streamError = String(parsed?.message || '实战关卡生成失败');
    };

    while (true) {
      const { value, done } = await reader.read();
      if (value) {
        buf += decoder.decode(value, { stream: !done });
        let sep = buf.indexOf('\n\n');
        while (sep !== -1) {
          dispatchBlock(buf.slice(0, sep));
          buf = buf.slice(sep + 2);
          sep = buf.indexOf('\n\n');
        }
      }
      if (done) break;
    }
    if (buf.trim()) dispatchBlock(buf);
    if (streamError) throw new Error(streamError);
    if (!finalResult) throw new Error('实战关卡流中断，请重试。');
    return finalResult;
  }

  return {
    dossierId,
    health: () => request('GET', '/v1/curriculum/health'),
    setModel: (id: string) => request('PUT', '/v1/curriculum/model', { id }),
    get: () => request('GET', `/v1/curriculum/dossiers/${encodeURIComponent(dossierId)}`),
    rawApi: (method, path, body) => request(method, mapCurriculumPath(dossierId, path), body),
    tutorStream,
    anatomyStream,
    gameStream,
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
