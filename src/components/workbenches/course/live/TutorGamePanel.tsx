import { useEffect, useMemo, useState } from 'react';
import type { GameProgressInfo } from '../../../../data/curriculum-live';
import type { TutorGameArtifact } from './runtime';

const GAME_STAGES: Array<{ id: GameProgressInfo['stage']; step: string; name: string }> = [
  { id: 'design', step: '01', name: '设计规则机制' },
  { id: 'stage', step: '02', name: '构建交互舞台' },
  { id: 'loop', step: '03', name: '编写胜负循环' },
  { id: 'verify', step: '04', name: '6 项门禁校验' },
];

interface GameMissionResult {
  status: 'win' | 'lose';
  score?: number;
  maxScore?: number;
  roundsCleared?: number;
  ruleViolated?: string;
  mistakeSummary?: string;
}

interface TutorGamePanelProps {
  artifact: TutorGameArtifact | null;
  loading?: boolean;
  unitTitle?: string;
  progress?: GameProgressInfo | null;
  onClose: () => void;
  onRegenerate?: () => void;
  onAskFollowUp: (prompt: string, boardContext: string) => void;
}

export default function TutorGamePanel({
  artifact,
  loading = false,
  unitTitle = '',
  progress = null,
  onClose,
  onRegenerate,
  onAskFollowUp,
}: TutorGamePanelProps) {
  const [wide, setWide] = useState(false);
  const [followUp, setFollowUp] = useState('');
  const [showVerify, setShowVerify] = useState(false);
  const [runtimeErr, setRuntimeErr] = useState<string | null>(null);
  const [missionResult, setMissionResult] = useState<GameMissionResult | null>(null);

  useEffect(() => {
    setRuntimeErr(null);
    setMissionResult(null);
    setShowVerify(false);
  }, [artifact?.id, loading]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    const onMsg = (ev: MessageEvent) => {
      const data = ev.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'reinlab:game-error' && typeof data.message === 'string') {
        setRuntimeErr(data.message.slice(0, 180));
      } else if (data.type === 'reinlab:game-result') {
        const st = data.status === 'win' ? 'win' : 'lose';
        setMissionResult({
          status: st,
          score: Number.isFinite(Number(data.score)) ? Number(data.score) : undefined,
          maxScore: Number.isFinite(Number(data.maxScore)) ? Number(data.maxScore) : undefined,
          roundsCleared: Number.isFinite(Number(data.roundsCleared)) ? Number(data.roundsCleared) : undefined,
          ruleViolated: typeof data.ruleViolated === 'string' ? data.ruleViolated.slice(0, 120) : undefined,
          mistakeSummary: typeof data.mistakeSummary === 'string' ? data.mistakeSummary.slice(0, 200) : undefined,
        });
      }
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, []);

  const verify = artifact?.verify;
  const verifyBadgeText = useMemo(() => {
    if (!verify) return null;
    return `${verify.passed ? '✓' : '!'} ${verify.score}/${verify.total} ga verify`;
  }, [verify]);

  const handleSend = () => {
    const q = followUp.trim();
    if (!q || !artifact) return;
    const ctx = `Game-Anything 实战关卡《${artifact.title}》（机制：${artifact.mechanic}；目标：${artifact.objective}）`;
    onAskFollowUp(q, ctx);
    setFollowUp('');
  };

  const handleDebriefTutor = () => {
    if (!artifact || !missionResult) return;
    const scorePart =
      missionResult.score !== undefined
        ? `得分 ${missionResult.score}${missionResult.maxScore !== undefined ? `/${missionResult.maxScore}` : ''}`
        : '';
    const prompt =
      missionResult.status === 'win'
        ? `我刚通关了实战关卡《${artifact.title}》（${scorePart || '全部任务完成'}）。请给我出一个更刁钻的边界反例，检验我是否真的吃透了「${artifact.mechanic}」。`
        : [
            `我在实战关卡《${artifact.title}》触发了失败/违例（${scorePart || '未能通关'}）。`,
            missionResult.ruleViolated ? `触犯的学科规则：${missionResult.ruleViolated}` : '',
            missionResult.mistakeSummary ? `失败细节：${missionResult.mistakeSummary}` : '',
            '请先一句话点出我刚才操作违背了哪条核心机制，再用一张对照白板帮我理清正确策略。',
          ]
            .filter(Boolean)
            .join('\n');
    const ctx = `Game-Anything 实战关卡《${artifact.title}》（机制：${artifact.mechanic}）`;
    onAskFollowUp(prompt, ctx);
  };

  return (
    <section
      className="curr-wb-panel curr-gm-panel"
      data-wide={wide ? '1' : '0'}
      aria-label={`Game-Anything 实战关卡：${artifact?.title || unitTitle}`}
    >
      <header className="curr-wb-bar">
        <div className="curr-wb-title">
          <span className="curr-wb-kicker curr-gm-kicker">GAME-ANYTHING 关卡</span>
          <b title={artifact?.title || progress?.title || unitTitle}>
            {artifact?.title || progress?.title || (loading ? '正在编译学科实战沙盒关卡…' : '实战沙盒关卡')}
          </b>
          {loading ? (
            <span className="curr-wb-live-pill">
              <i aria-hidden="true" />
              {progress?.label || '正在将学科规则转译为游戏机制…'}
            </span>
          ) : artifact?.mechanic ? (
            <small title={artifact.mechanic}>机制：{artifact.mechanic}</small>
          ) : null}
        </div>

        <div className="curr-wb-ctrls">
          {!loading && verifyBadgeText && (
            <button
              type="button"
              className="curr-wb-btn curr-gm-verify-btn"
              data-ok={verify?.passed ? '1' : '0'}
              onClick={() => setShowVerify((v) => !v)}
              title="查看 6 项 ga verify 自动验收门禁详情"
            >
              {verifyBadgeText}
            </button>
          )}
          {!loading && onRegenerate && (
            <button
              type="button"
              className="curr-wb-btn"
              onClick={onRegenerate}
              title="重新编译一套新的实战关卡"
            >
              ↻ 换一关重造
            </button>
          )}
          <button
            type="button"
            className="curr-wb-btn"
            onClick={() => setWide((v) => !v)}
            title={wide ? '恢复与右侧伴学并排对照' : '展开全宽试玩'}
          >
            {wide ? '对照伴学' : '全宽'}
          </button>
          <button
            type="button"
            className="curr-wb-close"
            onClick={onClose}
            aria-label="关闭实战关卡"
            title="关闭实战关卡（Esc）"
          >
            ×
          </button>
        </div>
      </header>

      <div className="curr-wb-stage curr-an-stage curr-gm-stage">
        {!loading && showVerify && verify && (
          <div className="curr-gm-verify-pop" role="region" aria-label="ga verify 验收详情">
            <header>
              <b>ga verify 6 项自动门禁{verify.repaired ? '（已自动修复重编译）' : ''}</b>
              <button type="button" onClick={() => setShowVerify(false)}>×</button>
            </header>
            <ul>
              {verify.checks.map((c) => (
                <li key={c.id} data-ok={c.ok ? '1' : '0'}>
                  <span>{c.ok ? '✓' : '✕'}</span>
                  <b>{c.label}</b>
                  <small>{c.detail}</small>
                </li>
              ))}
            </ul>
          </div>
        )}

        {!loading && runtimeErr && (
          <div className="curr-gm-banner" data-k="err">
            <span>沙盒运行时捕获异常：{runtimeErr}</span>
            {onRegenerate && (
              <button type="button" onClick={onRegenerate}>↻ 自动重造修复</button>
            )}
          </div>
        )}

        {!loading && missionResult && (
          <div className="curr-gm-banner" data-k={missionResult.status}>
            <span>
              <b>{missionResult.status === 'win' ? 'MISSION CLEARED · 关卡通关' : 'RULE VIOLATION · 触发机制违例'}</b>
              {missionResult.score !== undefined
                ? ` · ${missionResult.score}${missionResult.maxScore !== undefined ? `/${missionResult.maxScore}` : ''}`
                : ''}
              {missionResult.ruleViolated ? ` · ${missionResult.ruleViolated}` : ''}
            </span>
            <button type="button" onClick={handleDebriefTutor}>带战报问导师复盘 ↗</button>
          </div>
        )}

        {loading ? (
          <div className="curr-an-loading">
            <div className="curr-an-gear curr-gm-icon" aria-hidden="true">▶</div>
            <b>{progress?.title || '正在构建 Game-Anything 学科实战关卡'}</b>
            <p>{progress?.mechanic || unitTitle || '把本单元核心规则编译为可亲手操控的闯关机制…'}</p>
            <div className="curr-an-steps" role="list" aria-label="实战关卡编译进度">
              {GAME_STAGES.map((st, idx) => {
                const activeIdx = Math.max(0, GAME_STAGES.findIndex((x) => x.id === (progress?.stage || 'design')));
                const state = idx < activeIdx ? 'done' : idx === activeIdx ? 'active' : 'wait';
                return (
                  <div key={st.id} className="curr-an-step" data-s={state} role="listitem">
                    <span className="curr-an-step-no">{state === 'done' ? '✓' : st.step}</span>
                    <span>{st.name}</span>
                  </div>
                );
              })}
            </div>
            <div className="curr-an-rail" aria-hidden="true">
              <span style={{ width: `${Math.max(8, Math.min(99, progress?.pct ?? 10))}%` }} />
            </div>
            <div className="curr-an-stat">
              <span>{progress?.label || '设计规则机制与舞台…'}</span>
              <span>
                {progress?.chars ? `已生成 ${progress.chars} 字符` : 'SSE 流式编译 + ga verify'}
                {progress?.pct ? ` · ${progress.pct}%` : ''}
              </span>
            </div>
          </div>
        ) : artifact ? (
          <iframe
            key={artifact.id}
            className="curr-an-frame"
            sandbox="allow-scripts"
            srcDoc={artifact.html}
            title={`Game-Anything · ${artifact.title}`}
          />
        ) : (
          <div className="curr-wb-state">暂无实战沙盒关卡</div>
        )}
      </div>

      <footer className="curr-wb-foot">
        <div className="curr-wb-note">
          <b>通关目标</b>
          <span>
            {artifact?.objective || '直接操控舞台组件完成所有回合，守住本单元核心学科不变量。'}
          </span>
        </div>
        <div className="curr-wb-ask">
          <input
            type="text"
            value={followUp}
            onChange={(e) => setFollowUp(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleSend();
              }
            }}
            placeholder="针对这一关的机制追问导师（如：为什么这一步会触发违例？）…"
          />
          <button type="button" onClick={handleSend} disabled={!followUp.trim() || loading || !artifact}>
            按关追问 ↗
          </button>
        </div>
      </footer>
    </section>
  );
}
