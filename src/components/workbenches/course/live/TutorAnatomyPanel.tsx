import { useEffect, useMemo, useState } from 'react';
import type { TutorAnatomyArtifact } from './runtime';

/** 兜底把未包 IIFE 的内联 <script> 包进独立作用域，避免旧记录里 const top/name/status 与 window 冲突。 */
function isolateInlineScripts(html: string): string {
  if (!html || /<[^>]+\s+on(?:click|change|input)\s*=\s*["']/i.test(html)) return html;
  return html.replace(
    /<script(?![^>]*\b(?:src|type\s*=\s*["'](?:module|application\/json)["']))([^>]*)>([\s\S]*?)<\/script>/gi,
    (_m, attrs: string, code: string) => {
      const trimmed = String(code || '').trim();
      if (!trimmed || /^\(?function\s*\(|^\(\s*\(\s*\)\s*=>/.test(trimmed)) {
        return `<script${attrs}>${code}</script>`;
      }
      return `<script${attrs}>\n(() => {\n${trimmed}\n})();\n</script>`;
    },
  );
}

interface TutorAnatomyPanelProps {
  artifact: TutorAnatomyArtifact | null;
  loading?: boolean;
  concept?: string;
  onClose: () => void;
  onRegenerate?: () => void;
  onAskFollowUp: (prompt: string, boardContext: string) => void;
}

export default function TutorAnatomyPanel({
  artifact,
  loading = false,
  concept = '',
  onClose,
  onRegenerate,
  onAskFollowUp,
}: TutorAnatomyPanelProps) {
  const [wide, setWide] = useState(false);
  const [followUp, setFollowUp] = useState('');
  const safeHtml = useMemo(
    () => (artifact?.html ? isolateInlineScripts(artifact.html) : ''),
    [artifact?.html],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const handleSend = () => {
    const q = followUp.trim();
    if (!q || !artifact) return;
    const ctx = `互动原理剖面机《${artifact.title}》（物理隐喻：${artifact.metaphor}；概念：${artifact.concept}；操作提示：${artifact.controlsHint}）`;
    onAskFollowUp(q, ctx);
    setFollowUp('');
  };

  return (
    <section
      className="curr-wb-panel curr-an-panel"
      data-wide={wide ? '1' : '0'}
      aria-label={`Anatomy 互动原理剖面机：${artifact?.title || concept}`}
    >
      <header className="curr-wb-bar">
        <div className="curr-wb-title">
          <span className="curr-wb-kicker">ANATOMY 原理机</span>
          <b title={artifact?.title || concept}>
            {artifact?.title || (loading ? '正在构建等距机械剖面装置…' : '原理剖面机')}
          </b>
          {loading ? (
            <span className="curr-wb-live-pill">
              <i aria-hidden="true" />
              正在编译物理模型与等距 SVG…
            </span>
          ) : artifact?.metaphor ? (
            <small title={artifact.metaphor}>隐喻：{artifact.metaphor}</small>
          ) : null}
        </div>

        <div className="curr-wb-ctrls">
          {!loading && onRegenerate && (
            <button
              type="button"
              className="curr-wb-btn"
              onClick={onRegenerate}
              title="换一套等距机械装置重新生成"
            >
              ↻ 重造一台
            </button>
          )}
          <button
            type="button"
            className="curr-wb-btn"
            onClick={() => setWide((v) => !v)}
            title={wide ? '恢复与右侧伴学并排对照' : '展开全宽实验台'}
          >
            {wide ? '对照伴学' : '全宽'}
          </button>
          <button
            type="button"
            className="curr-wb-close"
            onClick={onClose}
            aria-label="关闭原理剖面机"
            title="关闭原理剖面机（Esc）"
          >
            ×
          </button>
        </div>
      </header>

      <div className="curr-wb-stage curr-an-stage">
        {loading ? (
          <div className="curr-an-loading">
            <div className="curr-an-gear" aria-hidden="true">⚙</div>
            <b>正在构建 Anatomy 互动原理剖面机</b>
            <p>{concept || '将当前概念转译为可拨动的桌面等距机械仪器（约 15–30 秒）…'}</p>
          </div>
        ) : artifact ? (
          <iframe
            key={artifact.id}
            className="curr-an-frame"
            sandbox="allow-scripts"
            srcDoc={safeHtml}
            title={`Anatomy · ${artifact.title}`}
          />
        ) : (
          <div className="curr-wb-state">暂无原理剖面机</div>
        )}
      </div>

      <footer className="curr-wb-foot">
        <div className="curr-wb-note">
          <b>拨动指南</b>
          <span>
            {artifact?.controlsHint || '可拨动仪器开关或滑块，观察实时仪表读数与内部机械联动。'}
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
            placeholder="对这台原理机追问（如：为什么拨到临界值会突然失效？）…"
          />
          <button type="button" onClick={handleSend} disabled={!followUp.trim() || loading || !artifact}>
            按机追问 ↗
          </button>
        </div>
      </footer>
    </section>
  );
}
