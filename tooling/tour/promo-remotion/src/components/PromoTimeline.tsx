import React from 'react';
import { AbsoluteFill, Audio, Sequence, interpolate, staticFile, useCurrentFrame } from 'remotion';
import {
  RHINE,
  VIDEO_FPS,
  secToFrame,
  type NormalizedTierPlan,
  type PromoLang,
} from '../theme';
import { RhineFrameChrome, RhineSignalWipe, RhineSubtitleBar } from './RhineChrome';
import { FootageShot } from './ShotFrame';

export type RenderLayerMode = 'full' | 'video-only' | 'overlays-only';

export type PromoCompProps = {
  lang?: PromoLang;
  renderLayer?: RenderLayerMode;
};

export const PromoTimeline: React.FC<{
  plan: NormalizedTierPlan;
  lang: PromoLang;
  tierLabel: string;
  isSizzle?: boolean;
  renderLayer?: RenderLayerMode;
}> = ({ plan, lang, tierLabel, isSizzle = false, renderLayer = 'full' }) => {
  const frame = useCurrentFrame();
  const curSec = frame / VIDEO_FPS;
  const isOverlaysOnly = renderLayer === 'overlays-only';
  const showOverlays = renderLayer !== 'video-only';

  const activeScene =
    plan.scenes.find((s) => curSec >= s.startSec && curSec < s.endSec) ??
    plan.scenes[plan.scenes.length - 1];

  const isCutBlack = curSec >= plan.openJawCutSec - 0.004;
  const isOpenJaw =
    activeScene?.layoutMode === 'open-jaw-hero' ||
    activeScene?.layoutMode === 'open-jaw-sizzle';

  // Hero90 #10 coastal breathing passage: remove ALL chrome cleanly by 60.000s!
  let chromeOpacity = isOpenJaw || isCutBlack ? 0 : 1;
  if (activeScene?.cleanAfterSec !== undefined) {
    const fadeStart = activeScene.cleanAfterSec - 0.5;
    chromeOpacity = interpolate(curSec, [fadeStart, activeScene.cleanAfterSec], [1, 0], {
      extrapolateLeft: 'clamp',
      extrapolateRight: 'clamp',
    });
  }

  const audioSrc = renderLayer === 'full' ? plan.audioByLang[lang] : '';

  return (
    <AbsoluteFill style={{ backgroundColor: isOverlaysOnly ? 'transparent' : RHINE.obsidian }}>
      {/* Broadcast -14 LUFS Stereo Master Audio */}
      {audioSrc ? <Audio src={staticFile(audioSrc)} /> : null}

      {/* Beat-locked Contiguous Scenes */}
      {plan.scenes.map((scene) => {
        const from = secToFrame(scene.startSec);
        const end = secToFrame(scene.endSec);
        const dur = Math.max(1, end - from);
        return (
          <Sequence key={scene.id} from={from} durationInFrames={dur}>
            <FootageShot
              scene={scene}
              lang={lang}
              durationInFrames={dur}
              openJawCutSec={plan.openJawCutSec}
              isSizzle={isSizzle}
              renderLayer={renderLayer}
            />
            {showOverlays && scene.wipeOnEntry && <RhineSignalWipe durationInFrames={14} />}
          </Sequence>
        );
      })}

      {/* Restrained Swiss Architectural Chrome */}
      {showOverlays && activeScene && chromeOpacity > 0.01 && (
        <RhineFrameChrome
          dark={activeScene.theme === 'obsidian'}
          eyebrow={activeScene.eyebrow}
          labCode={activeScene.labCode}
          labNum={activeScene.labNum}
          lang={lang}
          tierLabel={tierLabel}
          opacity={chromeOpacity}
        />
      )}

      {/* Localized Broadcast Subtitles (never displayed past openJawCutSec) */}
      {showOverlays &&
        plan.subtitles.map((sub, idx) => {
          const clampedEnd = Math.min(sub.endSec, plan.openJawCutSec - 0.02);
          if (clampedEnd <= sub.startSec + 0.05) return null;
          const from = secToFrame(sub.startSec);
          const end = secToFrame(clampedEnd);
          const dur = Math.max(1, end - from);
          const primary = sub.text[lang] || sub.text.zh;
          if (!primary) return null;
          return (
            <Sequence key={`sub-${idx}`} from={from} durationInFrames={dur}>
              <RhineSubtitleBar
                primary={primary}
                voice={sub.voice}
                lang={lang}
                durationInFrames={dur}
              />
            </Sequence>
          );
        })}
    </AbsoluteFill>
  );
};
