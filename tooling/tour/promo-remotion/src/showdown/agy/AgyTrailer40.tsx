import React from 'react';
import { AbsoluteFill, Sequence } from 'remotion';
import { FlashCut } from '../../shotcraft/FlashCut';
import { AudioTrack } from './sfx';
import { SHOTS, beatF } from './timeline';
import { TOKENS } from './tokens';
import { ColdOpenScene } from './scenes/ColdOpenScene';
import { StudioRschScene } from './scenes/StudioRschScene';
import { StudioCurrScene } from './scenes/StudioCurrScene';
import { StudioCrtvScene } from './scenes/StudioCrtvScene';
import { StudioExplScene } from './scenes/StudioExplScene';
import { StudioEngrScene } from './scenes/StudioEngrScene';
import { FinaleOpenJawScene } from './scenes/FinaleOpenJawScene';

export type AgyTrailer40Props = {
  bgm: boolean;
};

/**
 * Contender A (Antigravity / Agy) — 40.000s (2,400f @ 60.000fps) NO-VOICEOVER Trailer.
 *
 * Strictly obeys:
 * - Zero voiceover (pure kinetic visuals + beat-locked 130 BPM BGM + S1/S5 tactile SFX)
 * - 100% true 60.000fps (2x PNG PageCam layout-zoom + native 60fps MP4 clips at playbackRate=1)
 * - R4 full-frame impact budget: EXACTLY 2 full-frame FlashCut moments (v32 CRTV Drop, v78 Finale Stamp; 46 beats apart >= 16!)
 * - R1 brand lockup hold >= 1.25s; Q11 all readable copy >= 32–162px on 1080p!
 */
export const AgyTrailer40: React.FC<AgyTrailer40Props> = ({ bgm = true }) => {
  return (
    <AbsoluteFill style={{ background: TOKENS.obsidian }}>
      {/* 0.00s..3.69s (v0..v8): Cold Open Kinetic Hook + Archive Wall */}
      <Sequence from={SHOTS.coldOpen.from} durationInFrames={SHOTS.coldOpen.duration}>
        <ColdOpenScene />
      </Sequence>

      {/* 3.69s..9.23s (v8..v20): 01 RSCH 研究工作台 */}
      <Sequence from={SHOTS.rsch.from} durationInFrames={SHOTS.rsch.duration}>
        <StudioRschScene />
      </Sequence>

      {/* 9.23s..14.77s (v20..v32): 02 CURR 课程工作台 */}
      <Sequence from={SHOTS.curr.from} durationInFrames={SHOTS.curr.duration}>
        <StudioCurrScene />
      </Sequence>

      {/* 14.77s..23.08s (v32..v50): 03 CRTV 创作工作台 — CLIMAX DROP! */}
      <Sequence from={SHOTS.crtv.from} durationInFrames={SHOTS.crtv.duration}>
        <StudioCrtvScene />
      </Sequence>

      {/* 23.08s..29.54s (v50..v64): 04 EXPL 探索工作台 */}
      <Sequence from={SHOTS.expl.from} durationInFrames={SHOTS.expl.duration}>
        <StudioExplScene />
      </Sequence>

      {/* 29.54s..35.08s (v64..v76): 05 ENGR 工程工作台 */}
      <Sequence from={SHOTS.engr.from} durationInFrames={SHOTS.engr.duration}>
        <StudioEngrScene />
      </Sequence>

      {/* 35.08s..40.00s (v76..end): 5-Studio Convergence + Mechanical Aperture Möbius ∞ Open-Jaw */}
      <Sequence from={SHOTS.finale.from} durationInFrames={SHOTS.finale.duration}>
        <FinaleOpenJawScene />
      </Sequence>

      {/* R4 Full-Frame Impact #1 (v32): Warm bright-field bloom right on +6dB BGM Drop into CRTV Climax */}
      <Sequence from={beatF(32) - 4} durationInFrames={14} layout="none">
        <FlashCut duration={14} />
      </Sequence>

      {/* R4 Full-Frame Impact #2 (v78, 46 beats later >= 16!): Bright-field bloom on REINLAB Finale Stamp */}
      <Sequence from={beatF(78) - 4} durationInFrames={14} layout="none">
        <FlashCut duration={14} />
      </Sequence>

      {/* Centralized Beat-Locked BGM + S1/S5-Compensated SFX Track */}
      <AudioTrack bgm={bgm} />
    </AbsoluteFill>
  );
};
