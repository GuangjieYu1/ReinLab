import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import BenchFrame, { type FrameFace } from '../../BenchFrame';
import type { BenchProps } from '../../WorkbenchStudio';
import type { AnatomyProgressInfo, GameProgressInfo, LiveCurriculumAdapter } from '../../../../data/curriculum-live';
import { navigate } from '../../../../nav';
import {
  mountCurriculumRuntime,
  type CurriculumRuntimeHandle,
  type CurriculumUiState,
  type TutorAnatomyArtifact,
  type TutorGameArtifact,
  type TutorWhiteboardSpec,
} from './runtime';
import '../../engineering/explorer.css';
import './live-curriculum.css';

const TutorWhiteboardPanel = lazy(() => import('./TutorWhiteboardPanel'));
const TutorAnatomyPanel = lazy(() => import('./TutorAnatomyPanel'));
const TutorGamePanel = lazy(() => import('./TutorGamePanel'));

let katexLoadPromise: Promise<void> | null = null;

function ensureKatexLoaded(adapter: LiveCurriculumAdapter): Promise<void> {
  if (typeof window === 'undefined' || typeof document === 'undefined') return Promise.resolve();
  if ((window as unknown as { katex?: unknown }).katex) return Promise.resolve();
  if (katexLoadPromise) return katexLoadPromise;

  katexLoadPromise = new Promise<void>((resolve) => {
    const cssId = 'reinlab-curr-katex-css';
    if (!document.getElementById(cssId)) {
      const link = document.createElement('link');
      link.id = cssId;
      link.rel = 'stylesheet';
      link.href = adapter.katexAssetUrl('katex.min.css');
      link.onerror = () => link.remove();
      document.head.appendChild(link);
    }
    const jsId = 'reinlab-curr-katex-js';
    const existing = document.getElementById(jsId) as HTMLScriptElement | null;
    if (existing) {
      if ((window as unknown as { katex?: unknown }).katex) {
        resolve();
        return;
      }
      if (existing.dataset.failed === '1') {
        existing.remove();
      } else {
        existing.addEventListener('load', () => {
          window.dispatchEvent(new Event('reinlab:katex-ready'));
          resolve();
        }, { once: true });
        existing.addEventListener('error', () => {
          existing.remove();
          katexLoadPromise = null;
          resolve();
        }, { once: true });
        return;
      }
    }
    const script = document.createElement('script');
    script.id = jsId;
    script.defer = true;
    script.src = adapter.katexAssetUrl('katex.min.js');
    script.onload = () => {
      window.dispatchEvent(new Event('reinlab:katex-ready'));
      resolve();
    };
    script.onerror = () => {
      script.dataset.failed = '1';
      script.remove();
      katexLoadPromise = null;
      resolve();
    };
    document.head.appendChild(script);
  });
  return katexLoadPromise;
}

const STEP_META: Array<{ step: 1 | 2 | 3 | 4; id: string; label: string; en: string }> = [
  { step: 1, id: 'step01', label: '澄清与契约', en: 'INTAKE' },
  { step: 2, id: 'step02', label: '群研与藏书', en: 'SCOUT' },
  { step: 3, id: 'step03', label: '技能地图', en: 'MAP' },
  { step: 4, id: 'step04', label: '深度学习', en: 'LEARN' },
];

const RAIL_ICON: Record<1 | 2 | 3 | 4, ReactNode> = {
  1: (
    <svg viewBox="0 0 24 24">
      <path d="M5 3h9l5 5v13H5z" />
      <path d="M14 3v5h5M8 12h8M8 16h5" />
    </svg>
  ),
  2: (
    <svg viewBox="0 0 24 24">
      <path d="M4 5h6v14H4zM10 5h5v14h-5zM15 6l4-1 2 14-4 1z" />
    </svg>
  ),
  3: (
    <svg viewBox="0 0 24 24">
      <rect x="3" y="4" width="6" height="5" />
      <rect x="15" y="4" width="6" height="5" />
      <rect x="9" y="15" width="6" height="5" />
      <path d="M6 9v3h12V9M12 12v3" />
    </svg>
  ),
  4: (
    <svg viewBox="0 0 24 24">
      <rect x="3" y="4" width="18" height="13" />
      <path d="M10 8.5l5 2.5-5 2.5zM8 21h8M12 17v4" />
    </svg>
  ),
};

function fmtCny(n: number | undefined): string {
  const v = Number(n) || 0;
  return v < 0.01 && v > 0 ? v.toFixed(4) : v.toFixed(2);
}

export interface LiveCurriculumProps extends BenchProps {
  adapter: LiveCurriculumAdapter;
}

export default function LiveCurriculum({
  file,
  reduced,
  chrome,
  dossier,
  resume,
  onPosition,
  adapter,
}: LiveCurriculumProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<CurriculumRuntimeHandle | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activeWhiteboard, setActiveWhiteboard] = useState<{
    spec: TutorWhiteboardSpec;
    streaming: boolean;
  } | null>(null);
  const [activeAnatomy, setActiveAnatomy] = useState<{
    artifact: TutorAnatomyArtifact | null;
    loading: boolean;
    concept: string;
    contextText?: string;
    turnAt?: string;
    progress?: AnatomyProgressInfo | null;
  } | null>(null);
  const [activeGame, setActiveGame] = useState<{
    artifact: TutorGameArtifact | null;
    loading: boolean;
    unitTitle: string;
    focusConcept?: string;
    progress?: GameProgressInfo | null;
  } | null>(null);
  const [ui, setUi] = useState<CurriculumUiState>({
    step: 1,
    reach: { 1: true, 2: false, 3: false, 4: false },
    subject: dossier?.title ?? '',
    health: null,
    examOpen: false,
    theater: false,
  });

  const openResearch = useCallback((researchDossierId?: string) => {
    const q = new URLSearchParams({ preview: 'workbench', studio: 'research' });
    if (researchDossierId) q.set('dossier', researchDossierId);
    navigate(`${window.location.pathname}?${q.toString()}`);
  }, []);

  const resumeRef = useRef(resume);
  const onPositionRef = useRef(onPosition);
  resumeRef.current = resume;
  onPositionRef.current = onPosition;

  useEffect(() => {
    const el = hostRef.current;
    if (!el || !dossier?.id) return;
    setLoading(true);
    setLoadError(null);
    void ensureKatexLoaded(adapter);

    const handle = mountCurriculumRuntime(el, {
      dossierId: dossier.id,
      dossierTitle: dossier.title,
      adapter,
      resume: resumeRef.current,
      onPosition: (p) => onPositionRef.current?.(p),
      onOpenResearch: openResearch,
      onUiState: (next) => setUi(next),
      onOpenWhiteboard: (spec, meta) => {
        if (spec) { setActiveAnatomy(null); setActiveGame(null); }
        setActiveWhiteboard(spec ? { spec, streaming: !!meta?.streaming } : null);
      },
      onOpenAnatomy: (state) => {
        if (state) { setActiveWhiteboard(null); setActiveGame(null); }
        setActiveAnatomy(state);
      },
      onOpenGame: (state) => {
        if (state) { setActiveWhiteboard(null); setActiveAnatomy(null); }
        setActiveGame(state);
      },
      onLoaded: () => setLoading(false),
      onError: (msg) => {
        setLoading(false);
        setLoadError(msg);
      },
    });
    handleRef.current = handle;
      return () => {
      handleRef.current = null;
      setActiveWhiteboard(null);
      setActiveAnatomy(null);
      setActiveGame(null);
      handle.destroy();
    };
  }, [adapter, dossier?.id, dossier?.title, openResearch]);

  const faces: FrameFace[] = useMemo(
    () =>
      STEP_META.map((m) => ({
        id: m.id,
        label: m.label,
        en: m.en,
        locked: !ui.reach[m.step],
      })),
    [ui.reach],
  );

  const currentFace = STEP_META.find((m) => m.step === ui.step)?.id ?? 'step01';

  const handleFaceChange = useCallback((faceId: string) => {
    const found = STEP_META.find((m) => m.id === faceId);
    if (!found) return;
    handleRef.current?.goStep(found.step);
  }, []);

  // Group models for the compact header selector
  const h = ui.health;
  const modelGroups = useMemo(() => {
    const list: Array<{ id: string; model: string; providerLabel: string; selected?: boolean }> =
      h?.models ?? [];
    const map = new Map<string, typeof list>();
    for (const m of list) {
      const arr = map.get(m.providerLabel) ?? [];
      arr.push(m);
      map.set(m.providerLabel, arr);
    }
    return [...map.entries()];
  }, [h?.models]);

  const selectedModelId =
    (h?.models ?? []).find((m: { selected?: boolean; id: string }) => m.selected)?.id ??
    h?.modelId ??
    '';

  const lampModel = h ? (h.deepseekReady ? 'ok' : h.deepseekConfigured ? 'warn' : 'off') : 'idle';
  const lampSwarm = h ? (h.swarmReady ? 'ok' : 'off') : 'idle';
  const lampMaic = h ? (h.openmaicReady ? 'ok' : 'off') : 'idle';
  const spent = h?.spentCny ?? 0;
  const budgetTotal = h?.budgetCny ?? 10;
  const unknown = h ? !h.usageKnown : false;

  const tools = (
    <div className="curr-frame-tools">
      {modelGroups.length > 0 && (
        <label className="curr-frame-model" title="切换课程台推理模型">
          <span>MODEL</span>
          <select
            id="curr-modelsel-frame"
            value={selectedModelId}
            onChange={(e) => handleRef.current?.switchModel(e.target.value)}
          >
            {modelGroups.map(([group, items]) => (
              <optgroup key={group} label={group}>
                {items.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.model}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>
      )}
      <button
        type="button"
        className="curr-frame-link"
        data-tour-action="curr-open-research"
        onClick={() => openResearch()}
        title="站内切到研究台"
      >
        跳研究台 ↗
      </button>
    </div>
  );

  const status = (
    <>
      <span>
        <i className="en-sq" />
        真实数据
      </span>
      <span className="curr-sb-lamp" data-s={lampModel}>
        <i />
        模型
      </span>
      <span className="curr-sb-lamp" data-s={lampSwarm}>
        <i />
        群研 :3001
      </span>
      <span className="curr-sb-lamp" data-s={lampMaic}>
        <i />
        OpenMAIC :3000
      </span>
      <span data-alert={spent >= budgetTotal || undefined}>
        累计花费 ¥{fmtCny(spent)}
        {unknown ? '+' : ''} / ¥{fmtCny(budgetTotal)}
        {unknown
          ? `（含未上报 ${h?.unknownCalls ?? 0} 次，估 ¥${fmtCny(h?.estUnknownCny)}）`
          : ` · ${h?.calls ?? 0} 次`}
      </span>
    </>
  );

  return (
    <BenchFrame
      code="CURR"
      section="001"
      file={file}
      reduced={reduced}
      chrome={chrome}
      face={currentFace}
      onFace={handleFaceChange}
      faces={faces}
      keepMounted
      tools={tools}
      status={status}
      shutterLines={(f) => [
        `> mount ${f.en.toLowerCase()} · ${ui.subject || dossier?.title || 'curriculum'}`,
        `> dossier ${dossier?.id?.slice(0, 8) ?? '—'}`,
        '> ready',
      ]}
    >
      <div className="curr-bench-layout" data-exam={ui.examOpen ? '1' : '0'}>
        <div className="xp" data-wb-panel>
          <nav className="xp-bar" aria-label="课程阶段">
            {STEP_META.map((m) => {
              const unlocked = ui.reach[m.step];
              return (
                <button
                  key={m.id}
                  type="button"
                  data-tour-tab={`curr-${m.id}`}
                  aria-pressed={ui.step === m.step}
                  disabled={!unlocked}
                  title={unlocked ? `0${m.step} ${m.label}` : `0${m.step} ${m.label}（未解锁）`}
                  aria-label={`0${m.step} ${m.label}`}
                  onClick={() => handleRef.current?.goStep(m.step)}
                >
                  {RAIL_ICON[m.step]}
                </button>
              );
            })}
            <span className="xp-bar-foot">CURR</span>
          </nav>
        </div>

        <div className="curr-host" ref={hostRef}>
          <div className="curr-shell curr-body">
            <main className="curr-view" id="curr-mainview">
              {loading && (
                <div className="curr-loading-screen">正在载入课程档案…</div>
              )}
              {loadError && !loading && (
                <div className="curr-loading-screen">{loadError}</div>
              )}
              <div id="curr-v01" className="curr-v01" style={{ height: '100%' }} hidden />
              <div id="curr-v02" className="curr-v02" style={{ height: '100%' }} hidden />
              <div id="curr-v03" className="curr-v03" style={{ height: '100%' }} hidden />
              <div id="curr-v04" className="curr-v04" style={{ height: '100%' }} hidden />
            </main>
          </div>
          {activeWhiteboard && ui.step === 4 && !ui.examOpen && (
            <Suspense fallback={<div className="curr-wb-panel"><div className="curr-wb-state">正在展开互动白板…</div></div>}>
              <TutorWhiteboardPanel
                spec={activeWhiteboard.spec}
                streaming={activeWhiteboard.streaming}
                onClose={() => setActiveWhiteboard(null)}
                onAskFollowUp={(prompt, boardContext) => {
                  handleRef.current?.askFromWhiteboard(prompt, boardContext);
                }}
                onBuildAnatomy={(concept, boardContext) => {
                  handleRef.current?.buildAnatomy(concept, boardContext);
                }}
              />
            </Suspense>
          )}
          {activeAnatomy && ui.step === 4 && !ui.examOpen && (
            <Suspense fallback={<div className="curr-wb-panel"><div className="curr-wb-state">正在展开原理剖面机…</div></div>}>
              <TutorAnatomyPanel
                artifact={activeAnatomy.artifact}
                loading={activeAnatomy.loading}
                concept={activeAnatomy.concept}
                progress={activeAnatomy.progress}
                onClose={() => setActiveAnatomy(null)}
                onRegenerate={
                  activeAnatomy.concept
                    ? () =>
                        handleRef.current?.buildAnatomy(
                          activeAnatomy.concept,
                          activeAnatomy.contextText,
                          activeAnatomy.turnAt,
                          true,
                        )
                    : undefined
                }
                onAskFollowUp={(prompt, boardContext) => {
                  handleRef.current?.askFromWhiteboard(prompt, boardContext);
                }}
              />
            </Suspense>
          )}
          {activeGame && ui.step === 4 && !ui.examOpen && (
            <Suspense fallback={<div className="curr-wb-panel"><div className="curr-wb-state">正在展开 Game-Anything 实战关卡…</div></div>}>
              <TutorGamePanel
                artifact={activeGame.artifact}
                loading={activeGame.loading}
                unitTitle={activeGame.unitTitle}
                progress={activeGame.progress}
                onClose={() => setActiveGame(null)}
                onRegenerate={() =>
                  handleRef.current?.buildGame(activeGame.focusConcept, true)
                }
                onAskFollowUp={(prompt, boardContext) => {
                  handleRef.current?.askFromWhiteboard(prompt, boardContext);
                }}
              />
            </Suspense>
          )}
        </div>
      </div>
    </BenchFrame>
  );
}
