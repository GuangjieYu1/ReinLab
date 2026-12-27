import React from 'react';
import { AbsoluteFill, Easing, OffthreadVideo, Sequence, interpolate, staticFile, useCurrentFrame } from 'remotion';
import { PageCam } from '../../../shotcraft/PageCam';
import { GoalCard, ProofStrip, StudioHeader } from '../components';
import { CLAMP, CLIPS, EASE, FONTS, SCREENS, TOKENS } from '../tokens';
import { SHOTS, localBeat } from '../timeline';

/**
 * 03 · CRTV 创作台 — CLIMAX DROP! (v32..v50, 499f = 8.32s)
 * Synced directly to cat-walk.mp3 +6dB MAIN DROP #1!
 *
 * Beat 0..3   (0..83f):    3D Blender Director Viewport + Goal Card ("天津海博馆 · 1:1 实拍级宣传片")
 * Beat 3..11  (83..305f):  SIGNATURE 1:1 VERTICAL #FF6A00 SEAM WIPE (BeforeAfterSliderScrub physics @ 60fps!)
 *                          crtv-shot8-previs-60fps.mp4 <-> crtv-shot8-final-60fps.mp4
 * Beat 11..13 (305..360f): Explosive Full-Bleed Whale Shark Atrium (crtv-shot5-final-60fps.mp4)
 * Beat 13..15 (360..416f): 3-Column Cinema Triptych (Shot 1 Exterior | Shot 4 Sea Reptiles | Shot 6 Ancient Ship)
 * Beat 15..18 (416..499f): Golden Sunset Bohai Bay Dome Pull-Back (crtv-shot7-final-60fps.mp4) + ProofStrip
 */

// Exact BeforeAfterSliderScrub velocity-contrast seam profile scaled cleanly to 222f @ 60fps
const seamPercentAt = (f: number): number => {
  if (f < 20) return 14; // Hold to read 3D Blender Pre-Vis clearly
  if (f < 44) return interpolate(f, [20, 44], [14, 84], { ...CLAMP, easing: Easing.out(Easing.cubic) }); // Fast fling!
  if (f < 64) return interpolate(f, [44, 64], [84, 76], { ...CLAMP, easing: Easing.inOut(Easing.cubic) }); // Bounce settle
  if (f < 102) return 76; // Awe hold on Photorealistic portal
  if (f < 182) return interpolate(f, [102, 182], [76, 44], { ...CLAMP, easing: Easing.inOut(Easing.quad) }); // Slow hypnotic 1:1 scrub
  return interpolate(f, [182, 214], [44, 100], { ...CLAMP, easing: Easing.inOut(Easing.cubic) }); // Final wipe into pure cinema!
};

export const StudioCrtvScene: React.FC = () => {
  const frame = useCurrentFrame();

  const bWipe = localBeat(SHOTS.crtv, 35); // ~83
  const bWhale = localBeat(SHOTS.crtv, 43); // ~305
  const bTriptych = localBeat(SHOTS.crtv, 45); // ~360
  const bSunset = localBeat(SHOTS.crtv, 47); // ~416
  const totalDur = SHOTS.crtv.duration; // ~499

  // === PHASE 1: 3D Blender Director Viewport + Goal Card ===
  if (frame < bWipe) {
    return (
      <AbsoluteFill style={{ background: TOKENS.obsidian, overflow: 'hidden' }}>
        <PageCam
          src={SCREENS.crtv3dDirector}
          pageH={1080}
          frame={frame}
          ease={EASE.camSmooth}
          keys={[
            { frame: 0, cx: 740, cy: 480, zoom: 1.08, rotX: 3, rotY: -4, persp: 1500 },
            { frame: bWipe, cx: 660, cy: 440, zoom: 1.28, rotX: 1, rotY: -1, persp: 1500 },
          ]}
        />
        <StudioHeader index="03" code="CRTV" titleZh="创作工作台" dark frame={frame} />
        <GoalCard
          studioTag="03 CRTV"
          intentLabel="影视制片目标"
          goalText="天津海博馆 · 1:1 实拍级宣传片"
          subTags={['Blender 3D 走位预演', 'Seedance 1:1 渲染成片', '零手动 AE 抠像']}
          exitAt={bWipe - 14}
          frame={frame}
        />
      </AbsoluteFill>
    );
  }

  // === PHASE 2: Signature 1:1 Vertical #FF6A00 Seam Wipe ===
  if (frame < bWhale) {
    const local = frame - bWipe;
    const p = seamPercentAt(local);
    const x = (p / 100) * 1920;

    // Velocity-driven handle squish (exact BeforeAfterSliderScrub physics!)
    const v = Math.abs(seamPercentAt(local) - seamPercentAt(local - 1));
    const squish = 1 + Math.min(v / 4.2, 1) * 0.22;
    const showSeam = p > 0.5 && p < 99.5;

    return (
      <AbsoluteFill style={{ background: TOKENS.obsidian, overflow: 'hidden' }}>
        {/* Underlying BEFORE: Full-Textured Blender 3D Pre-Vis (true 60fps, 1:1 synced!) */}
        <Sequence from={bWipe} durationInFrames={bWhale - bWipe + 4} layout="none">
          <OffthreadVideo
            src={staticFile(CLIPS.crtvShot8Previs)}
            startFrom={24}
            playbackRate={1}
            muted
            style={{ position: 'absolute', inset: 0, width: 1920, height: 1080, objectFit: 'cover' }}
          />
        </Sequence>

        {/* Revealed AFTER (left of seam): Photorealistic Seedance Final Film (true 60fps, 1:1 synced!) */}
        <div
          style={{
            position: 'absolute',
            inset: 0,
            clipPath: `inset(0 ${Math.max(0, 1920 - x)}px 0 0)`,
          }}
        >
          <Sequence from={bWipe} durationInFrames={bWhale - bWipe + 4} layout="none">
            <OffthreadVideo
              src={staticFile(CLIPS.crtvShot8Final)}
              startFrom={24}
              playbackRate={1}
              muted
              style={{ position: 'absolute', inset: 0, width: 1920, height: 1080, objectFit: 'cover' }}
            />
          </Sequence>
        </div>

        {/* Signature #FF6A00 Rhine Orange vertical seam blade + velocity-squishing handle */}
        {showSeam && (
          <>
            <div
              style={{
                position: 'absolute',
                left: x - 3,
                top: 0,
                width: 6,
                height: 1080,
                background: TOKENS.orange,
                boxShadow: '0 0 28px rgba(255, 106, 0, 0.85), 0 0 6px rgba(255,255,255,0.9)',
                zIndex: 35,
              }}
            />
            <div
              style={{
                position: 'absolute',
                left: x - 46,
                top: 540 - 46,
                width: 92,
                height: 92,
                borderRadius: 46,
                background: TOKENS.obsidian,
                border: `4px solid ${TOKENS.orange}`,
                boxShadow: '0 10px 36px rgba(0, 0, 0, 0.65)',
                transform: `scaleX(${squish})`,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 12,
                zIndex: 36,
              }}
            >
              <div
                style={{
                  width: 0,
                  height: 0,
                  borderTop: '11px solid transparent',
                  borderBottom: '11px solid transparent',
                  borderRight: '14px solid #FFFFFF',
                }}
              />
              <div
                style={{
                  width: 0,
                  height: 0,
                  borderTop: '11px solid transparent',
                  borderBottom: '11px solid transparent',
                  borderLeft: `14px solid ${TOKENS.orange}`,
                }}
              />
            </div>
          </>
        )}

        {/* Crisp Corner Labels (>=36px Q11!) */}
        <div
          style={{
            position: 'absolute',
            left: 44,
            top: 38,
            zIndex: 40,
            background: TOKENS.orange,
            color: '#FFFFFF',
            fontFamily: FONTS.sans,
            fontSize: 36,
            fontWeight: 900,
            padding: '12px 26px',
            boxShadow: '0 14px 36px rgba(0,0,0,0.45)',
            opacity: interpolate(p, [18, 28], [0, 1], CLAMP),
          }}
        >
          SEEDANCE 实拍级成片
        </div>

        <div
          style={{
            position: 'absolute',
            right: 44,
            top: 38,
            zIndex: 40,
            background: 'rgba(10, 11, 13, 0.9)',
            border: '1.5px solid rgba(255,255,255,0.22)',
            color: '#FFFFFF',
            fontFamily: FONTS.sans,
            fontSize: 36,
            fontWeight: 800,
            padding: '12px 26px',
            boxShadow: '0 14px 36px rgba(0,0,0,0.45)',
            opacity: interpolate(p, [84, 96], [1, 0], CLAMP),
          }}
        >
          BLENDER 3D 走位预演
        </div>

        {/* Bottom concise 1:1 lock banner */}
        <div
          style={{
            position: 'absolute',
            left: '50%',
            bottom: 42,
            transform: 'translateX(-50%)',
            zIndex: 40,
            background: 'rgba(10, 11, 13, 0.9)',
            border: '1.5px solid rgba(255,255,255,0.2)',
            borderLeft: `6px solid ${TOKENS.orange}`,
            padding: '14px 34px',
            display: 'flex',
            alignItems: 'center',
            gap: 20,
            boxShadow: '0 18px 44px rgba(0,0,0,0.5)',
          }}
        >
          <span
            style={{
              fontFamily: FONTS.mono,
              fontSize: 34,
              fontWeight: 800,
              color: TOKENS.orangeBright,
            }}
          >
            1:1 FRAME LOCK
          </span>
          <span
            style={{
              fontFamily: FONTS.sans,
              fontSize: 40,
              fontWeight: 800,
              color: '#FFFFFF',
            }}
          >
            3D 机位走位 1:1 直出成片
          </span>
        </div>
      </AbsoluteFill>
    );
  }

  // === PHASE 3A: Explosive Full-Bleed Whale Shark Atrium (Shot #5) ===
  if (frame < bTriptych) {
    return (
      <AbsoluteFill style={{ background: TOKENS.obsidian }}>
        <Sequence from={bWhale} durationInFrames={bTriptych - bWhale + 4} layout="none">
          <OffthreadVideo
            src={staticFile(CLIPS.crtvShot5Final)}
            startFrom={40}
            playbackRate={1}
            muted
            style={{ width: 1920, height: 1080, objectFit: 'cover' }}
          />
        </Sequence>
        <StudioHeader index="03" code="CRTV" titleZh="全片高潮 · 鲸鲨主厅" dark frame={frame - bWhale} />
      </AbsoluteFill>
    );
  }

  // === PHASE 3B: 3-Column Architectural Cinema Triptych (Shots #1, #4, #6) ===
  if (frame < bSunset) {
    const local = frame - bTriptych;
    const bays = [
      { src: CLIPS.crtvShot1Final, startFrom: 40, tag: 'SHOT 01 · 渤海湾外景', delay: 0 },
      { src: CLIPS.crtvShot4Final, startFrom: 20, tag: 'SHOT 04 · 龙的时代展厅', delay: 4 },
      { src: CLIPS.crtvShot6Final, startFrom: 30, tag: 'SHOT 06 · 海洋文明古船', delay: 8 },
    ] as const;

    return (
      <AbsoluteFill style={{ background: TOKENS.obsidian, flexDirection: 'row', gap: 6, padding: 0 }}>
        {bays.map((bay) => {
          const slide = interpolate(local, [bay.delay, bay.delay + 12], [0, 1], {
            ...CLAMP,
            easing: EASE.outExpo,
          });
          return (
            <div
              key={bay.tag}
              style={{
                flex: 1,
                height: 1080,
                position: 'relative',
                overflow: 'hidden',
                transform: `translateY(${(1 - slide) * 80}px)`,
                opacity: Math.min(1, slide * 1.5),
              }}
            >
              <Sequence from={bTriptych} durationInFrames={bSunset - bTriptych + 4} layout="none">
                <OffthreadVideo
                  src={staticFile(bay.src)}
                  startFrom={bay.startFrom}
                  playbackRate={1}
                  muted
                  style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                />
              </Sequence>
              <div
                style={{
                  position: 'absolute',
                  left: 24,
                  right: 24,
                  bottom: 36,
                  background: 'rgba(10, 11, 13, 0.88)',
                  borderLeft: `5px solid ${TOKENS.orange}`,
                  padding: '12px 20px',
                  fontFamily: FONTS.sans,
                  fontSize: 34,
                  fontWeight: 800,
                  color: '#FFFFFF',
                }}
              >
                {bay.tag}
              </div>
            </div>
          );
        })}
      </AbsoluteFill>
    );
  }

  // === PHASE 3C: Golden Sunset Bohai Bay Finale (Shot #7) + Proof Strip ===
  return (
    <AbsoluteFill style={{ background: TOKENS.obsidian }}>
      <Sequence from={bSunset} durationInFrames={totalDur - bSunset + 4} layout="none">
        <OffthreadVideo
          src={staticFile(CLIPS.crtvShot7Final)}
          startFrom={70}
          playbackRate={1}
          muted
          style={{ width: 1920, height: 1080, objectFit: 'cover' }}
        />
      </Sequence>
      <StudioHeader index="03" code="CRTV" titleZh="创作工作台" dark frame={frame - bSunset} />
      <ProofStrip
        eyebrow="CRTV // 1:1 CINEMA LOCK"
        headline="3D 白模直出实拍成片 · 零抠像"
        metrics={[
          { label: '8 镜实景建模' },
          { label: '1:1 运镜锁死', accent: 'orange' },
          { label: '一键拼片' },
        ]}
        enterAt={bSunset + 4}
        frame={frame}
      />
    </AbsoluteFill>
  );
};
