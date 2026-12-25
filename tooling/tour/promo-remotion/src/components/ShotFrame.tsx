import React from 'react';
import {
  AbsoluteFill,
  Easing,
  OffthreadVideo,
  Sequence,
  interpolate,
  staticFile,
  useCurrentFrame,
} from 'remotion';
import {
  FONTS,
  RHINE,
  VIDEO_FPS,
  secToFrame,
  type NormalizedPromoScene,
  type PromoLang,
} from '../theme';
import { EditorialTitleOverlay, FullFrameSlamEnvelope } from './RhineChrome';
import type { RenderLayerMode } from './PromoTimeline';

const BadgePill: React.FC<{ label: string; dark?: boolean; align?: 'left' | 'right' }> = ({
  label,
  dark = true,
  align = 'left',
}) => (
  <div
    style={{
      position: 'absolute',
      bottom: 112,
      ...(align === 'left' ? { left: 32 } : { right: 32 }),
      padding: '8px 16px',
      background: dark ? 'rgba(8, 8, 8, 0.88)' : 'rgba(244, 243, 239, 0.94)',
      border: dark ? '1px solid rgba(255,255,255,0.18)' : '1px solid rgba(20,18,19,0.22)',
      borderLeft: `3px solid ${RHINE.accent}`,
      fontFamily: FONTS.mono,
      fontSize: 15,
      fontWeight: 600,
      letterSpacing: '0.1em',
      color: dark ? '#FBFBF9' : RHINE.ink,
      pointerEvents: 'none',
    }}
  >
    {label}
  </div>
);

/**
 * Renders any Hero90 / Sizzle40 scene faithfully following 6.3 Astra High's direction.
 * Supports `renderLayer` (`'full' | 'video-only' | 'overlays-only'`) so 60fps video footage
 * renders ONCE and localized vector overlays composite cleanly at 60+ fps across ZH/EN/JA.
 */
export const FootageShot: React.FC<{
  scene: NormalizedPromoScene;
  lang: PromoLang;
  durationInFrames: number;
  openJawCutSec: number;
  isSizzle?: boolean;
  renderLayer?: RenderLayerMode;
}> = ({ scene, lang, durationInFrames, openJawCutSec, isSizzle = false, renderLayer = 'full' }) => {
  const frame = useCurrentFrame();
  const absSec = scene.startSec + frame / VIDEO_FPS;
  const dark = scene.theme === 'obsidian';

  const showVideo = renderLayer !== 'overlays-only';
  const showOverlays = renderLayer !== 'video-only';
  const bg = showVideo ? (dark ? RHINE.obsidian : RHINE.paper) : 'transparent';

  const primarySrc = scene.clipByLang[lang] || scene.clipByLang.zh;
  const secondarySrc = scene.secondaryClipByLang?.[lang] || scene.secondaryClipByLang?.zh;
  const tertiarySrc = scene.tertiaryClipByLang?.[lang] || scene.tertiaryClipByLang?.zh;

  // ── OPEN-JAW CUT TO PURE OBSIDIAN SILENCE (exact frame 5336 Hero90 / 2340 Sizzle40) ──
  if (
    (scene.layoutMode === 'open-jaw-hero' || scene.layoutMode === 'open-jaw-sizzle') &&
    absSec >= openJawCutSec - 0.004
  ) {
    return showVideo ? <AbsoluteFill style={{ backgroundColor: RHINE.obsidian }} /> : null;
  }

  // ── HERO90 #7: SIGNATURE 1:1 CRTV PRE-VIS -> FINAL FILM SEAM REVEAL (ZERO ZOOM/PAN!) ──
  if (scene.layoutMode === 'crtv-1to1-seam' && secondarySrc) {
    const seamStartF = secToFrame((scene.seamStartSec ?? scene.startSec + 2.143) - scene.startSec);
    const seamEndF = secToFrame((scene.seamEndSec ?? scene.startSec + 3.214) - scene.startSec);
    const wipePct = interpolate(frame, [seamStartF, seamEndF], [100, 0], {
      extrapolateLeft: 'clamp',
      extrapolateRight: 'clamp',
      easing: Easing.bezier(0.22, 1, 0.36, 1),
    });

    const preVisLabel = lang === 'zh' ? '3D 实时预演 · PRE-VIS' : lang === 'ja' ? '3D プリビズ · PRE-VIS' : '3D PRE-VIS';
    const finalLabel = scene.secondaryLabel?.[lang] || (lang === 'zh' ? '最终成片 · FINAL FILM' : 'FINAL RENDERED FILM');

    return (
      <FullFrameSlamEnvelope active={showVideo && scene.slamOnEntry}>
        <AbsoluteFill style={{ backgroundColor: bg, overflow: 'hidden' }}>
          {showVideo && (
            <>
              <OffthreadVideo
                src={staticFile(secondarySrc)}
                muted
                style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }}
              />
              {wipePct > 0.1 && (
                <div
                  style={{
                    position: 'absolute',
                    inset: 0,
                    clipPath: `inset(0 ${(100 - wipePct).toFixed(2)}% 0 0)`,
                  }}
                >
                  <OffthreadVideo
                    src={staticFile(primarySrc)}
                    muted
                    style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                  />
                </div>
              )}
              {wipePct > 0.4 && wipePct < 99.6 && (
                <div
                  style={{
                    position: 'absolute',
                    top: 0,
                    bottom: 0,
                    left: `${wipePct.toFixed(2)}%`,
                    width: 3,
                    background: RHINE.accent,
                  }}
                />
              )}
            </>
          )}

          {showOverlays && (
            <>
              {wipePct > 22 && <BadgePill label={preVisLabel} dark align="left" />}
              {wipePct < 78 && (
                <div
                  style={{
                    position: 'absolute',
                    bottom: 112,
                    right: 480,
                    padding: '8px 16px',
                    background: 'rgba(8, 8, 8, 0.90)',
                    border: '1px solid rgba(255,255,255,0.18)',
                    borderLeft: `3px solid ${RHINE.accent}`,
                    fontFamily: FONTS.mono,
                    fontSize: 15,
                    fontWeight: 600,
                    letterSpacing: '0.1em',
                    color: '#FBFBF9',
                    pointerEvents: 'none',
                  }}
                >
                  {finalLabel}
                </div>
              )}
              <EditorialTitleOverlay
                title={scene.title[lang]}
                purposeLine={scene.purposeLine[lang]}
                eyebrow={scene.eyebrow}
                dark
                durationInFrames={durationInFrames}
                holdUntilLocalFrame={Math.min(durationInFrames, secToFrame(3.2))}
                lang={lang}
              />
            </>
          )}
        </AbsoluteFill>
      </FullFrameSlamEnvelope>
    );
  }

  // ── HERO90 #3: RSCH CONCURRENT BUDGET/TEAM (LEFT 1/3) + LIVE COMM BUS -> EXPAND FULL ──
  if (scene.layoutMode === 'rsch-split-expand' && secondarySrc) {
    const collapseStartF = secToFrame(3.6);
    const collapseEndF = secToFrame(4.4);
    const leftPct = interpolate(frame, [collapseStartF, collapseEndF], [34, 0], {
      extrapolateLeft: 'clamp',
      extrapolateRight: 'clamp',
      easing: Easing.bezier(0.22, 1, 0.36, 1),
    });

    return (
      <FullFrameSlamEnvelope active={showVideo && scene.slamOnEntry}>
        <AbsoluteFill style={{ backgroundColor: bg, overflow: 'hidden' }}>
          {showVideo && (
            <>
              <div
                style={{
                  position: 'absolute',
                  top: 0,
                  bottom: 0,
                  left: `${leftPct.toFixed(2)}%`,
                  right: 0,
                  overflow: 'hidden',
                }}
              >
                <OffthreadVideo
                  src={staticFile(primarySrc)}
                  muted
                  style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                />
              </div>
              {leftPct > 0.5 && (
                <div
                  style={{
                    position: 'absolute',
                    top: 0,
                    bottom: 0,
                    left: 0,
                    width: `${leftPct.toFixed(2)}%`,
                    overflow: 'hidden',
                    borderRight: `2px solid ${RHINE.accent}`,
                  }}
                >
                  <OffthreadVideo
                    src={staticFile(secondarySrc)}
                    muted
                    style={{ width: '100%', height: '100%', objectFit: 'cover', objectPosition: 'left center' }}
                  />
                </div>
              )}
            </>
          )}

          {showOverlays && (
            <>
              {leftPct > 10 && scene.secondaryLabel?.[lang] && (
                <BadgePill label={scene.secondaryLabel[lang]} dark align="left" />
              )}
              <EditorialTitleOverlay
                title={scene.title[lang]}
                purposeLine={scene.purposeLine[lang]}
                eyebrow={scene.eyebrow}
                dark
                durationInFrames={durationInFrames}
                holdUntilLocalFrame={secToFrame(3.8)}
                lang={lang}
              />
            </>
          )}
        </AbsoluteFill>
      </FullFrameSlamEnvelope>
    );
  }

  // ── HERO90 #12: ENGR CONCURRENT 3-LANE BUILD (LEFT 2/3) + LIVE ADMIN VERIFY -> EXPAND PASS ──
  if (scene.layoutMode === 'engr-split-expand' && secondarySrc) {
    const expandStartF = secToFrame((scene.splitSec ?? scene.startSec + 4.821) - scene.startSec);
    const expandEndF = expandStartF + 26;
    const leftPct = interpolate(frame, [expandStartF, expandEndF], [62, 0], {
      extrapolateLeft: 'clamp',
      extrapolateRight: 'clamp',
      easing: Easing.bezier(0.22, 1, 0.36, 1),
    });

    return (
      <FullFrameSlamEnvelope active={showVideo && scene.slamOnEntry}>
        <AbsoluteFill style={{ backgroundColor: bg, overflow: 'hidden' }}>
          {showVideo && (
            <>
              <div
                style={{
                  position: 'absolute',
                  top: 0,
                  bottom: 0,
                  left: `${leftPct.toFixed(2)}%`,
                  right: 0,
                  overflow: 'hidden',
                }}
              >
                <OffthreadVideo
                  src={staticFile(secondarySrc)}
                  muted
                  style={{ width: '100%', height: '100%', objectFit: 'cover', objectPosition: 'center center' }}
                />
              </div>
              {leftPct > 0.5 && (
                <div
                  style={{
                    position: 'absolute',
                    top: 0,
                    bottom: 0,
                    left: 0,
                    width: `${leftPct.toFixed(2)}%`,
                    overflow: 'hidden',
                    borderRight: `2px solid ${RHINE.accent}`,
                  }}
                >
                  <OffthreadVideo
                    src={staticFile(primarySrc)}
                    muted
                    style={{ width: '100%', height: '100%', objectFit: 'cover', objectPosition: 'left center' }}
                  />
                </div>
              )}
            </>
          )}

          {showOverlays && (
            <>
              {leftPct < 20 && scene.secondaryLabel?.[lang] && (
                <BadgePill label={scene.secondaryLabel[lang]} dark align="right" />
              )}
              <EditorialTitleOverlay
                title={scene.title[lang]}
                purposeLine={scene.purposeLine[lang]}
                eyebrow={scene.eyebrow}
                dark={false}
                durationInFrames={durationInFrames}
                holdUntilLocalFrame={expandStartF}
                lang={lang}
              />
            </>
          )}
        </AbsoluteFill>
      </FullFrameSlamEnvelope>
    );
  }

  // ── HERO90 #13: OPEN-JAW CONVERGENCE -> GLITCH -> MOBIUS -> CUT AT 88.929s ──
  if (scene.layoutMode === 'open-jaw-hero') {
    if (!showVideo) return null;
    const glitchStartF = secToFrame(2.143);
    const mobius2StartF = secToFrame(4.286);
    const cutLocalF = secToFrame(openJawCutSec - scene.startSec);

    return (
      <AbsoluteFill style={{ backgroundColor: RHINE.obsidian, overflow: 'hidden' }}>
        {secondarySrc && (
          <Sequence from={0} durationInFrames={glitchStartF}>
            <OffthreadVideo
              src={staticFile(secondarySrc)}
              muted
              style={{ width: '100%', height: '100%', objectFit: 'cover' }}
            />
          </Sequence>
        )}
        <Sequence from={glitchStartF} durationInFrames={Math.max(1, mobius2StartF - glitchStartF)}>
          <OffthreadVideo
            src={staticFile(primarySrc)}
            muted
            style={{ width: '100%', height: '100%', objectFit: 'cover' }}
          />
        </Sequence>
        <Sequence from={mobius2StartF} durationInFrames={Math.max(1, cutLocalF - mobius2StartF)}>
          <OffthreadVideo
            src={staticFile(tertiarySrc || primarySrc)}
            muted
            style={{ width: '100%', height: '100%', objectFit: 'cover' }}
          />
        </Sequence>
        {frame >= cutLocalF - 2 && frame < cutLocalF && (
          <AbsoluteFill
            style={{
              background:
                'linear-gradient(180deg, transparent 48%, rgba(255,106,0,0.92) 49.5%, rgba(255,255,255,0.95) 50%, transparent 51.5%)',
            }}
          />
        )}
      </AbsoluteFill>
    );
  }

  // ── SIZZLE40 #11: OPEN-JAW MOBIUS -> HARD CUT AT 39.000s (FRAME 2340) ──
  if (scene.layoutMode === 'open-jaw-sizzle') {
    if (!showVideo) return null;
    const cutLocalF = secToFrame(openJawCutSec - scene.startSec);
    return (
      <AbsoluteFill style={{ backgroundColor: RHINE.obsidian, overflow: 'hidden' }}>
        <OffthreadVideo
          src={staticFile(primarySrc)}
          muted
          style={{ width: '100%', height: '100%', objectFit: 'cover' }}
        />
        {frame >= cutLocalF - 2 && frame < cutLocalF && (
          <AbsoluteFill
            style={{
              background:
                'linear-gradient(180deg, transparent 48%, rgba(255,106,0,0.95) 49.5%, #FFFFFF 50%, transparent 51.5%)',
            }}
          />
        )}
      </AbsoluteFill>
    );
  }

  // ── SEQUENTIAL CUT (Primary Clip -> Hard/Match Cut to Secondary Clip at splitSec) ──
  const isSequential = scene.layoutMode === 'sequential-cut' && Boolean(secondarySrc) && scene.splitSec !== undefined;
  const splitLocalF = isSequential ? secToFrame(scene.splitSec! - scene.startSec) : durationInFrames;

  // ── RESTRAINED DETERMINISTIC CAMERA MOTION (Q3: ZERO HANDHELD SHAKE!) ──
  const isCoastalBreathe = scene.layoutMode === 'coastal-breathe';
  const isSizzleNoMotion =
    scene.id === 's40-expl-flight' || scene.id === 's40-crtv-match' || scene.id === 's40-open-jaw-convergence';

  const p = interpolate(frame, [0, durationInFrames], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
    easing: Easing.bezier(0.25, 0.05, 0.25, 1),
  });

  let scale = 1.0;
  let rotX = 0;
  let rotY = 0;
  if (!isCoastalBreathe && !isSizzleNoMotion) {
    if (scene.cameraMotion === 'push-in') {
      scale = interpolate(p, [0, 1], [1.0, 1.055]);
    } else if (scene.cameraMotion === 'pull-back') {
      scale = interpolate(p, [0, 1], [1.06, 1.0]);
    } else if (scene.cameraMotion === 'orbit-tilt') {
      scale = interpolate(p, [0, 1], [1.02, 1.055]);
      rotY = interpolate(p, [0, 1], [-2.8, 2.8]);
      rotX = interpolate(p, [0, 1], [1.2, 0.4]);
    }
  }

  const transformStyle =
    rotX !== 0 || rotY !== 0
      ? `perspective(2200px) scale(${scale.toFixed(4)}) rotateY(${rotY.toFixed(2)}deg) rotateX(${rotX.toFixed(2)}deg)`
      : scale !== 1.0
        ? `scale(${scale.toFixed(4)})`
        : undefined;

  const holdUntilLocalF = scene.cleanAfterSec
    ? secToFrame(scene.cleanAfterSec - scene.startSec)
    : scene.titleHoldUntilSec
      ? secToFrame(scene.titleHoldUntilSec - scene.startSec)
      : undefined;

  return (
    <FullFrameSlamEnvelope active={showVideo && scene.slamOnEntry}>
      <AbsoluteFill style={{ backgroundColor: bg, overflow: 'hidden' }}>
        {showVideo && (
          <AbsoluteFill style={{ transform: transformStyle, transformOrigin: '50% 50%' }}>
            {isSequential ? (
              <>
                <Sequence from={0} durationInFrames={Math.max(1, splitLocalF)}>
                  <OffthreadVideo
                    src={staticFile(primarySrc)}
                    muted
                    style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                  />
                </Sequence>
                <Sequence from={splitLocalF} durationInFrames={Math.max(1, durationInFrames - splitLocalF)}>
                  <OffthreadVideo
                    src={staticFile(secondarySrc!)}
                    muted
                    style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                  />
                </Sequence>
              </>
            ) : (
              <OffthreadVideo
                src={staticFile(primarySrc)}
                muted
                style={{ width: '100%', height: '100%', objectFit: 'cover' }}
              />
            )}
          </AbsoluteFill>
        )}

        {showVideo && isSequential && frame >= splitLocalF && frame < splitLocalF + 4 && (
          <AbsoluteFill
            style={{
              border: `2px solid rgba(255, 106, 0, ${interpolate(frame, [splitLocalF, splitLocalF + 4], [0.85, 0])})`,
              pointerEvents: 'none',
            }}
          />
        )}

        {showOverlays && (
          <>
            {isSequential && frame >= splitLocalF + 4 && scene.secondaryLabel?.[lang] && (
              <BadgePill label={scene.secondaryLabel[lang]} dark={dark} align="right" />
            )}
            <EditorialTitleOverlay
              title={scene.title[lang]}
              purposeLine={scene.purposeLine[lang]}
              kineticHit={scene.kineticHit?.[lang]}
              eyebrow={scene.eyebrow}
              dark={dark}
              durationInFrames={durationInFrames}
              holdUntilLocalFrame={scene.id === 's40-access' ? secToFrame(3.75) : holdUntilLocalF}
              isSizzle={isSizzle}
              showFiveLabRail={scene.layoutMode === 'archive-rail'}
              lang={lang}
              position={
                scene.layoutMode === 'hero-intro' || scene.id === 's40-access'
                  ? 'center-hero'
                  : 'top-left'
              }
            />
          </>
        )}
      </AbsoluteFill>
    </FullFrameSlamEnvelope>
  );
};
