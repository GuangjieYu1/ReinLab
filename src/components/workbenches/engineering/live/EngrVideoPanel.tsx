import { useCallback, useEffect, useRef, useState } from 'react';
import { api, engrApiUrl, errMsg } from './api';
import type { GitDiagramVideo } from './types';

// ReinLab 原生莱茵风格架构解说视频面板（02 GITDIAGRAM 视频）
// 左：暗房监看器（1280×720 H.264 + TTS / 分镜幻灯兜底）；右：可点击跳转时间轴的分镜脚本。

function fmtTime(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function withBust(url: string, bust: string): string {
  const proxied = engrApiUrl(url);
  if (!bust) return proxied;
  return `${proxied}${proxied.includes('?') ? '&' : '?'}v=${encodeURIComponent(bust)}`;
}

export interface EngrVideoPanelProps {
  projectId: string;
  repoId: string;
  repoLabel: string;
  toast: (msg: string, tone?: 'ok' | 'warn' | 'error') => void;
}

export default function EngrVideoPanel({ projectId, repoId, repoLabel, toast }: EngrVideoPanelProps) {
  const [video, setVideo] = useState<GitDiagramVideo | null>(null);
  const [loading, setLoading] = useState(true);
  const [rendering, setRendering] = useState(false);
  const [error, setError] = useState('');
  const [cacheBust, setCacheBust] = useState('');
  const [duration, setDuration] = useState(0);
  const [active, setActive] = useState(0);
  const videoRef = useRef<HTMLVideoElement>(null);
  const seqRef = useRef(0);
  const toastRef = useRef(toast);
  toastRef.current = toast;

  const base = `/api/projects/${encodeURIComponent(projectId)}/gitdiagram/video`;

  const applyVideo = (v: GitDiagramVideo, bust: string) => {
    setVideo(v);
    setCacheBust(bust);
    setDuration(0);
    setActive(0);
  };

  useEffect(() => {
    const id = ++seqRef.current;
    setLoading(true);
    setError('');
    setVideo(null);
    api<{ video: GitDiagramVideo }>(`${base}?repoId=${encodeURIComponent(repoId)}`)
      .then((res) => {
        if (id === seqRef.current && res.video) applyVideo(res.video, res.video.generatedAt || '');
      })
      .catch((e) => {
        if (id !== seqRef.current) return;
        const msg = errMsg(e);
        setError(msg);
        toastRef.current(`解说视频加载失败：${msg}`, 'error');
      })
      .finally(() => {
        if (id === seqRef.current) setLoading(false);
      });
  }, [base, repoId]);

  const regenerate = useCallback(async () => {
    const id = ++seqRef.current;
    setRendering(true);
    setError('');
    try {
      const res = await api<{ video: GitDiagramVideo }>(base, { method: 'POST', body: { repoId } });
      if (id !== seqRef.current) return;
      applyVideo(res.video, String(Date.now()));
      toastRef.current(
        res.video.renderError ? `已生成分镜，视频渲染失败：${res.video.renderError}` : '架构解说视频已重新生成',
        res.video.renderError ? 'warn' : 'ok',
      );
    } catch (e) {
      if (id !== seqRef.current) return;
      const msg = errMsg(e);
      setError(msg);
      toastRef.current(`生成视频失败：${msg}`, 'error');
    } finally {
      if (id === seqRef.current) {
        setRendering(false);
        setLoading(false);
      }
    }
  }, [base, repoId]);

  const scenes = video?.scenes || [];
  const hasVideo = Boolean(video?.videoUrl);
  const busy = loading || rendering;
  const src = hasVideo ? withBust(video!.videoUrl, cacheBust) : '';
  const scene = scenes[active];

  const jumpTo = (idx: number) => {
    setActive(idx);
    const el = videoRef.current;
    if (!el || !scenes.length) return;
    const total = duration || el.duration;
    if (!Number.isFinite(total) || total <= 0) return;
    el.currentTime = (idx / scenes.length) * total;
    el.play().catch(() => {});
  };

  const onTimeUpdate = () => {
    const el = videoRef.current;
    if (!el || !scenes.length || !Number.isFinite(el.duration) || el.duration <= 0) return;
    const idx = Math.min(scenes.length - 1, Math.floor((el.currentTime / el.duration) * scenes.length));
    setActive((prev) => (prev === idx ? prev : idx));
  };

  return (
    <div className="enlive-video-wrap">
      {/* 左侧暗房播放器 */}
      <section className="enlive-video-stage">
        <div className="enlive-video-head">
          <div style={{ minWidth: 0 }}>
            <div className="rh-micro" style={{ color: '#9a9792' }}>GITDIAGRAM EXPLAINER // 1280×720 H.264 + TTS</div>
            <strong style={{ display: 'block', fontSize: 15, color: '#f0eeea', marginTop: 2 }}>{repoLabel}</strong>
          </div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginLeft: 'auto' }}>
            {hasVideo && (
              <a
                href={src}
                download
                className="rh-btn enlive-btn-sm"
                style={{ borderColor: '#5a5754', color: '#ff7a1a', textDecoration: 'none' }}
              >
                ↓ 下载 MP4
              </a>
            )}
            <button
              type="button"
              className="rh-btn enlive-btn-sm is-accent"
              disabled={busy}
              onClick={() => void regenerate()}
            >
              {rendering ? '渲染中…' : '↻ 重新生成解说视频'}
            </button>
          </div>
        </div>

        <div className="enlive-video-monitor">
          <div className="enlive-video-frame">
            <div className="enlive-video-bar">
              <span>
                <i style={{ display: 'inline-block', width: 6, height: 6, background: '#ff7a1a', marginRight: 6 }} />
                RHINE LAB CINEMA MONITOR
              </span>
              <span>{fmtTime(video?.generatedAt)}</span>
            </div>

            {busy ? (
              <div className="enlive-video-placeholder">
                <div className="rh-micro" style={{ color: '#ff7a1a' }}>
                  {rendering ? 'RENDERING // LLM STORYBOARD → TTS → FFMPEG' : 'LOADING // CACHED EXPLAINER'}
                </div>
                <p style={{ margin: '8px 0 0', fontSize: 12, color: '#9a9792' }}>
                  {rendering ? '正在生成架构解说分镜与配音视频（约 30–90 秒）…' : '读取已缓存的架构讲解视频…'}
                </p>
              </div>
            ) : hasVideo ? (
              <video
                key={src}
                ref={videoRef}
                controls
                playsInline
                src={src}
                className="enlive-video-el"
                onLoadedMetadata={(e) => setDuration(e.currentTarget.duration || 0)}
                onTimeUpdate={onTimeUpdate}
              />
            ) : scene ? (
              <div className="enlive-video-slide">
                <div className="rh-micro" style={{ color: '#ff7a1a', display: 'flex', justifyContent: 'space-between' }}>
                  <span>{scene.code}</span>
                  <span>
                    {String(active + 1).padStart(2, '0')} / {String(scenes.length).padStart(2, '0')}
                  </span>
                </div>
                <div>
                  <h2 style={{ margin: 0, fontSize: 24, color: '#fbfbf9' }}>{scene.title}</h2>
                  {scene.subtitle && <div style={{ marginTop: 6, fontSize: 13, color: '#b8b4ad' }}>{scene.subtitle}</div>}
                  {scene.bullets?.length ? (
                    <ul style={{ margin: '14px 0 0', paddingLeft: 18, color: '#ecebe7', fontSize: 13.5, lineHeight: 1.7 }}>
                      {scene.bullets.map((b, j) => (
                        <li key={j}>{b}</li>
                      ))}
                    </ul>
                  ) : null}
                </div>
                <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 12 }}>
                  <p className="rh-mono" style={{ margin: 0, fontSize: 11.5, color: '#9a9792', lineHeight: 1.5 }}>
                    {scene.narration}
                  </p>
                  <div style={{ display: 'flex', gap: 6, flex: 'none' }}>
                    <button
                      type="button"
                      className="rh-btn enlive-btn-sm"
                      style={{ borderColor: '#5a5754', color: '#f0eeea' }}
                      disabled={active === 0}
                      onClick={() => setActive((i) => Math.max(0, i - 1))}
                    >
                      ← 上一镜
                    </button>
                    <button
                      type="button"
                      className="rh-btn enlive-btn-sm"
                      style={{ borderColor: '#5a5754', color: '#f0eeea' }}
                      disabled={active >= scenes.length - 1}
                      onClick={() => setActive((i) => Math.min(scenes.length - 1, i + 1))}
                    >
                      下一镜 →
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <div className="enlive-video-placeholder">
                <div className="rh-micro" style={{ color: '#9a9792' }}>{error ? `ERR // ${error}` : 'NO SIGNAL'}</div>
                <button type="button" className="rh-btn is-accent enlive-btn-sm" style={{ marginTop: 12 }} onClick={() => void regenerate()}>
                  立即生成解说视频 →
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="enlive-video-foot rh-mono">
          <span>ENGINE // {video?.engine || '—'}</span>
          <span>
            {scenes.length ? `SCENE ${String(active + 1).padStart(2, '0')} / ${String(scenes.length).padStart(2, '0')}` : 'STANDBY'}
          </span>
        </div>
      </section>

      {/* 右侧纸面分镜脚本 */}
      <aside className="enlive-video-board">
        <div className="enlive-bar" style={{ minHeight: 38, background: 'var(--rh-paper)' }}>
          <span className="rh-micro">STORYBOARD // 分镜脚本</span>
          <span className="enlive-badge is-ink" style={{ marginLeft: 'auto' }}>
            {String(scenes.length).padStart(2, '0')} SCENES
          </span>
        </div>
        <div className="enlive-scroll" style={{ padding: 12, display: 'grid', gap: 8, alignContent: 'start' }}>
          {!scenes.length ? (
            <div className="rh-card" style={{ borderStyle: 'dashed', color: 'var(--rh-ink-3)' }}>
              {busy ? '正在生成分镜脚本…' : '暂无分镜脚本，点击左侧「重新生成解说视频」。'}
            </div>
          ) : (
            scenes.map((s, i) => {
              const on = i === active;
              return (
                <button
                  key={`${s.idx}-${s.code}`}
                  type="button"
                  className="enlive-card"
                  data-active={on ? 'true' : undefined}
                  style={{ textAlign: 'left' }}
                  onClick={() => jumpTo(i)}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontFamily: 'var(--rh-f-mono)', fontSize: 10.5, color: on ? 'var(--rh-accent)' : 'var(--rh-ink-4)' }}>
                    <span>{String(i + 1).padStart(2, '0')} / {String(scenes.length).padStart(2, '0')}</span>
                    <span>{s.code}</span>
                  </div>
                  <strong style={{ fontSize: 13.5 }}>{s.title}</strong>
                  {s.subtitle && <div style={{ fontSize: 12, color: 'var(--rh-ink-3)' }}>{s.subtitle}</div>}
                  {s.bullets?.length ? (
                    <ul style={{ margin: '4px 0 0', paddingLeft: 16, fontSize: 12, color: 'var(--rh-ink-2)' }}>
                      {s.bullets.map((b, j) => (
                        <li key={j}>{b}</li>
                      ))}
                    </ul>
                  ) : null}
                  {s.narration && (
                    <div className="rh-mono" style={{ fontSize: 11, color: 'var(--rh-ink-3)', paddingTop: 6, borderTop: '1px solid var(--rh-line-2)' }}>
                      VO // {s.narration}
                    </div>
                  )}
                </button>
              );
            })
          )}
        </div>
      </aside>
    </div>
  );
}
