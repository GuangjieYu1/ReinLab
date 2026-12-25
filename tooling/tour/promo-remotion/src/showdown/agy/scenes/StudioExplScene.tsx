import React from 'react';
import { AbsoluteFill, Img, OffthreadVideo, Sequence, interpolate, staticFile, useCurrentFrame } from 'remotion';
import { DigitRoll } from '../../../shotcraft/DigitRoll';
import { PageCam } from '../../../shotcraft/PageCam';
import { GoalCard, ProofStrip, StudioHeader } from '../components';
import { CLAMP, CLIPS, EASE, FONTS, SCREENS, TOKENS } from '../tokens';
import { SHOTS, localBeat } from '../timeline';

/**
 * 04 · EXPL 探索台 (v50..v64, 387f = 6.45s)
 * Beat 0..3     (0..83f):    Goal Card ("大连 12 月旅拍 · 不踩坑机位") over live MapLibre plan
 * Beat 3..7.6   (83..211f):  1,016-Building Golden-Hour 3D Sun Whitebox + DigitRoll odometer
 * Beat 7.6..14  (211..387f): 176f (<180f cap!) buttery true-60fps stepped Dalian coastal flight + Review Photo Dock!
 */
export const StudioExplScene: React.FC = () => {
  const frame = useCurrentFrame();

  const bWhitebox = localBeat(SHOTS.expl, 53); // ~83
  const bFlight = SHOTS.expl.duration - 176; // exact 176f window (< 180f MP4 cap -> ZERO end freeze!)
  const bReviewDock = bFlight + 88; // docks in final 1.46s while coastline glides at 60fps

  const reviewSlide = interpolate(frame, [bReviewDock, bReviewDock + 18], [0, 1], {
    ...CLAMP,
    easing: EASE.heavyOut,
  });

  const whiteboxTagIn = interpolate(frame, [bWhitebox + 2, bWhitebox + 16], [0, 1], {
    ...CLAMP,
    easing: EASE.outExpo,
  });

  return (
    <AbsoluteFill style={{ background: TOKENS.alabaster, overflow: 'hidden' }}>
      {/* Phase 1 (0..bWhitebox): MapLibre Coastline Plan behind Goal Card */}
      {frame < bWhitebox && (
        <PageCam
          src={SCREENS.explMap}
          pageH={1080}
          frame={frame}
          ease={EASE.camSmooth}
          keys={[
            { frame: 0, cx: 960, cy: 540, zoom: 1.04, rotX: 0, rotY: 0, persp: 1600 },
            { frame: bWhitebox, cx: 880, cy: 520, zoom: 1.18, rotX: 3, rotY: 2, persp: 1600 },
          ]}
        />
      )}

      {/* Phase 2 (bWhitebox..bFlight): 1,016-Building Golden-Hour 3D Sun Whitebox */}
      {frame >= bWhitebox && frame < bFlight && (
        <PageCam
          src={SCREENS.explWhitebox}
          pageH={1080}
          frame={frame - bWhitebox}
          ease={EASE.camSmooth}
          keys={[
            { frame: 0, cx: 830, cy: 510, zoom: 1.14, rotX: 6, rotY: 5, persp: 1500 },
            { frame: bFlight - bWhitebox, cx: 760, cy: 505, zoom: 1.48, rotX: 9, rotY: -4, persp: 1500 },
          ]}
        />
      )}

      {/* Phase 3 (bFlight..end): True-60fps Stepped Dalian Coastline Aerial Flight (176f < 180f) */}
      {frame >= bFlight && (
        <AbsoluteFill style={{ background: TOKENS.alabaster }}>
          <Sequence from={bFlight} durationInFrames={SHOTS.expl.duration - bFlight + 2} layout="none">
            <OffthreadVideo
              src={staticFile(CLIPS.explDalianFlight)}
              startFrom={2}
              playbackRate={1}
              muted
              style={{ width: 1920, height: 1080, objectFit: 'cover' }}
            />
          </Sequence>
        </AbsoluteFill>
      )}

      {/* Top-right 1,016-Building Solar Telemetry Odometer Plate during Whitebox */}
      {frame >= bWhitebox && frame < bFlight && (
        <div
          style={{
            position: 'absolute',
            top: 34,
            right: 40,
            zIndex: 42,
            background: TOKENS.obsidian,
            border: '1.5px solid rgba(255,255,255,0.18)',
            borderRight: `6px solid ${TOKENS.orange}`,
            padding: '16px 28px',
            display: 'flex',
            alignItems: 'center',
            gap: 20,
            opacity: whiteboxTagIn,
            transform: `translateX(${(1 - whiteboxTagIn) * 40}px)`,
            boxShadow: '0 18px 44px rgba(0,0,0,0.32)',
          }}
        >
          <Sequence from={bWhitebox} durationInFrames={bFlight - bWhitebox} layout="none">
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
              <DigitRoll value="1016" delay={6} fontSize={44} color={TOKENS.orangeBright} />
              <span
                style={{
                  fontFamily: FONTS.sans,
                  fontSize: 34,
                  fontWeight: 800,
                  color: '#FFFFFF',
                }}
              >
                栋实景白模 · 16:05 黄金日照
              </span>
            </div>
          </Sequence>
        </div>
      )}

      {/* Top-right Flight Status Tag during 60fps Aerial Glide */}
      {frame >= bFlight && (
        <div
          style={{
            position: 'absolute',
            top: 34,
            right: 40,
            zIndex: 42,
            background: TOKENS.obsidian,
            border: '1.5px solid rgba(255,255,255,0.18)',
            borderRight: `6px solid ${TOKENS.orange}`,
            padding: '14px 26px',
            fontFamily: FONTS.sans,
            fontSize: 34,
            fontWeight: 800,
            color: '#FFFFFF',
            boxShadow: '0 16px 40px rgba(0,0,0,0.3)',
          }}
        >
          星海公园 → 滨海路 · 实景航线预演
        </div>
      )}

      {/* Staged Dalian Real Photo Review Dock sliding in from right during final 1.4s */}
      {frame >= bReviewDock && (
        <div
          style={{
            position: 'absolute',
            right: 40,
            top: 112,
            width: 560,
            zIndex: 43,
            background: TOKENS.obsidian,
            border: '2px solid rgba(255,255,255,0.2)',
            borderTop: `6px solid ${TOKENS.orange}`,
            boxShadow: '0 28px 72px rgba(0, 0, 0, 0.45)',
            transform: `translateX(${(1 - reviewSlide) * 620}px)`,
            opacity: Math.min(1, reviewSlide * 1.4),
            overflow: 'hidden',
          }}
        >
          <div
            style={{
              padding: '12px 20px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              borderBottom: '1px solid rgba(255,255,255,0.14)',
            }}
          >
            <span
              style={{
                fontFamily: FONTS.mono,
                fontSize: 26,
                fontWeight: 800,
                color: TOKENS.orangeBright,
                whiteSpace: 'nowrap',
              }}
            >
              04 REVIEW · 实拍回看
            </span>
            <span
              style={{
                fontFamily: FONTS.mono,
                fontSize: 26,
                fontWeight: 700,
                color: '#FFFFFF',
                whiteSpace: 'nowrap',
              }}
            >
              48 REFS
            </span>
          </div>
          <div style={{ width: 560, height: 470, overflow: 'hidden', position: 'relative' }}>
            <Img
              src={staticFile(SCREENS.explReview)}
              style={{
                width: 1180,
                height: 664,
                objectFit: 'cover',
                objectPosition: 'left top',
                transform: 'translate(-156px, -184px)',
              }}
            />
          </div>
        </div>
      )}

      <StudioHeader index="04" code="EXPL" titleZh="探索工作台" frame={frame} />

      <GoalCard
        studioTag="04 EXPL"
        intentLabel="旅拍踩点目标"
        goalText="大连 12 月旅拍 · 不踩坑机位"
        subTags={['1,016 栋实景光照建模', '小红书 48 图交叉避坑', '机位焦段一键导出']}
        exitAt={bWhitebox - 12}
        frame={frame}
      />

      <ProofStrip
        eyebrow="EXPL // SOLAR SCOUT"
        headline="光照白模 + 航线预演 · 到点开机"
        metrics={[
          { label: '1,016 栋建筑' },
          { label: '黄金光线锁定', accent: 'orange' },
          { label: '48 实拍参考' },
        ]}
        enterAt={bFlight + 8}
        frame={frame}
      />
    </AbsoluteFill>
  );
};
