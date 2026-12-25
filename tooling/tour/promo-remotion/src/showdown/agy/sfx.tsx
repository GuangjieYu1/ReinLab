import React from 'react';
import { Audio, Sequence, interpolate, staticFile, useCurrentFrame } from 'remotion';
import {
  BGM_SRC,
  BGM_START_FROM_F,
  OUTPUT_AUDIO_OFFSET_F,
  SHOTS,
  TOTAL_FRAMES,
  beatF,
} from './timeline';

/**
 * S1-Clean SFX catalog (subset of verified manifest.json assets with exact measured peakLagFramesAt60fps).
 * ZERO banned game-bleep UI tones; ZERO duplicate pairs; every long sample bounded with durationInFrames.
 */
export const SFX_FILES = {
  cameraLensShutter: { path: 'showdown/audio/sfx/camera/camera-lens-shutter.mp3', peakLagF: 1.57, durF: 86 },
  cameraShutterHard: { path: 'showdown/audio/sfx/camera/camera-shutter-hard.mp3', peakLagF: 8.61, durF: 38 },
  clickCamera: { path: 'showdown/audio/sfx/camera/click-camera.mp3', peakLagF: 11.63, durF: 22 },
  zoomAirFast: { path: 'showdown/audio/sfx/camera/zoom-air-fast.mp3', peakLagF: 28.62, durF: 77 },
  breakGlitchDigital: { path: 'showdown/audio/sfx/data/break-glitch-digital.mp3', peakLagF: 0.89, durF: 65 },
  dataScan: { path: 'showdown/audio/sfx/data/data-scan.mp3', peakLagF: 19.36, durF: 122 },
  glitchVirtualQuick: { path: 'showdown/audio/sfx/data/glitch-virtual-quick.mp3', peakLagF: 79.57, durF: 123 },
  bassHitFuturistic: { path: 'showdown/audio/sfx/impact/bass-hit-futuristic.mp3', peakLagF: 12.61, durF: 165 },
  hitBlow: { path: 'showdown/audio/sfx/impact/hit-blow.mp3', peakLagF: 11.29, durF: 36 },
  impactDeepWhoosh: { path: 'showdown/audio/sfx/impact/impact-deep-whoosh.mp3', peakLagF: 37.95, durF: 244 },
  impactMovieEpic: { path: 'showdown/audio/sfx/impact/impact-movie-epic.mp3', peakLagF: 84.61, durF: 309 },
  impactZoomQuick: { path: 'showdown/audio/sfx/impact/impact-zoom-quick.mp3', peakLagF: 31.02, durF: 74 },
  stompApocalyptic: { path: 'showdown/audio/sfx/impact/stomp-apocalyptic.mp3', peakLagF: 23.16, durF: 171 },
  shimmerSparkleSweep: { path: 'showdown/audio/sfx/light/shimmer-sparkle-sweep.mp3', peakLagF: 55.78, durF: 180 },
  sparkle: { path: 'showdown/audio/sfx/light/sparkle.mp3', peakLagF: 88.54, durF: 273 },
  gearLockMetallic: { path: 'showdown/audio/sfx/mech/gear-lock-metallic.mp3', peakLagF: 13.72, durF: 66 },
  lockDigital: { path: 'showdown/audio/sfx/mech/lock-digital.mp3', peakLagF: 11.37, durF: 66 },
  lockQuick: { path: 'showdown/audio/sfx/mech/lock-quick.mp3', peakLagF: 0.93, durF: 68 },
  paperMoveQuick: { path: 'showdown/audio/sfx/paper/paper-move-quick.mp3', peakLagF: 25.39, durF: 55 },
  paperStaple: { path: 'showdown/audio/sfx/paper/paper-staple.mp3', peakLagF: 7.13, durF: 70 },
  riserCine: { path: 'showdown/audio/sfx/riser/riser-cine.mp3', peakLagF: 70.06, durF: 289 },
  markerPenLine: { path: 'showdown/audio/sfx/text/marker-pen-line.mp3', peakLagF: 2.59, durF: 75 },
  typewriterHitHard: { path: 'showdown/audio/sfx/text/typewriter-hit-hard.mp3', peakLagF: 2.4, durF: 67 },
  typewriterHitSoft: { path: 'showdown/audio/sfx/text/typewriter-hit-soft.mp3', peakLagF: 8.74, durF: 33 },
  airWhooshPowerful: { path: 'showdown/audio/sfx/transition/air-whoosh-powerful.mp3', peakLagF: 13.72, durF: 111 },
  sweepMetalQuick: { path: 'showdown/audio/sfx/transition/sweep-metal-quick.mp3', peakLagF: 37.04, durF: 104 },
  sweepShort: { path: 'showdown/audio/sfx/transition/sweep-short.mp3', peakLagF: 27.59, durF: 37 },
  swooshQuick: { path: 'showdown/audio/sfx/transition/swoosh-quick.mp3', peakLagF: 20.19, durF: 47 },
  transitionSnap: { path: 'showdown/audio/sfx/transition/transition-snap.mp3', peakLagF: 6.84, durF: 35 },
  transitionSoft: { path: 'showdown/audio/sfx/transition/transition-soft.mp3', peakLagF: 27.19, durF: 77 },
  whooshBig: { path: 'showdown/audio/sfx/transition/whoosh-big.mp3', peakLagF: 43.17, durF: 140 },
  whooshFast: { path: 'showdown/audio/sfx/transition/whoosh-fast.mp3', peakLagF: 43.5, durF: 106 },
  pop: { path: 'showdown/audio/sfx/ui/pop.mp3', peakLagF: 2.2, durF: 29 },
  switchClickQuick: { path: 'showdown/audio/sfx/ui/switch-click-quick.mp3', peakLagF: 0.37, durF: 63 },
  switchTap: { path: 'showdown/audio/sfx/ui/switch-tap.mp3', peakLagF: 0.34, durF: 67 },
} as const;

export type SfxId = keyof typeof SFX_FILES;

export type SfxCue = {
  readonly id: SfxId;
  readonly targetPeakF: number;
  readonly volume: number;
  readonly note: string;
  readonly durationInFrames?: number;
  readonly alignStart?: boolean; // when true, align file start instead of peak (e.g., riser lead-in)
};

/**
 * S5 Dual-Offset alignment:
 * Sequence.from = targetPeakF - peakLagF - OUTPUT_AUDIO_OFFSET_F
 */
export const computeSfxFrom = (cue: SfxCue): number => {
  const lag = cue.alignStart ? 0 : SFX_FILES[cue.id].peakLagF;
  return Math.max(0, Math.round(cue.targetPeakF - lag - OUTPUT_AUDIO_OFFSET_F));
};

/**
 * Declarative central SFX timeline — EVERY cue is anchored to `beatF(n)` or `SHOTS.<id>.from + offset`!
 * Disciplined mix: BGM sits at 0.34, crisp foley at 0.25-0.48, hero R4 slams at 0.56-0.62.
 */
export const SFX_CUES: readonly SfxCue[] = [
  // === COLD OPEN (v0..v8, f0..f222) ===
  { id: 'hitBlow', targetPeakF: beatF(1), volume: 0.42, note: 'Cold open: punch card 一句目标' },
  { id: 'swooshQuick', targetPeakF: beatF(2), volume: 0.36, note: 'Cold open: cut to whale shark' },
  { id: 'hitBlow', targetPeakF: beatF(3), volume: 0.44, note: 'Cold open: punch card 自主交付' },
  { id: 'cameraLensShutter', targetPeakF: beatF(4), volume: 0.42, note: 'Cold open: archive wall reveal' },
  // 5-studio pill cascade (stair-stepped volume per S2)
  { id: 'switchTap', targetPeakF: beatF(5), volume: 0.34, durationInFrames: 20, note: 'Archive index pill 01' },
  { id: 'switchClickQuick', targetPeakF: beatF(5) + 8, volume: 0.30, durationInFrames: 20, note: 'Archive index pill 02' },
  { id: 'switchTap', targetPeakF: beatF(5) + 15, volume: 0.26, durationInFrames: 20, note: 'Archive index pill 03' },
  { id: 'switchClickQuick', targetPeakF: beatF(5) + 21, volume: 0.22, durationInFrames: 20, note: 'Archive index pill 04' },
  { id: 'switchTap', targetPeakF: beatF(5) + 26, volume: 0.19, durationInFrames: 20, note: 'Archive index pill 05' },

  // === 01 RSCH (v8..v20, f222..f554) ===
  { id: 'transitionSoft', targetPeakF: SHOTS.rsch.from, volume: 0.40, note: 'Enter 01 RSCH goal card' },
  // Dual-sample mechanical keystroke pair (S2/S4)
  { id: 'typewriterHitHard', targetPeakF: SHOTS.rsch.from + 12, volume: 0.30, durationInFrames: 18, note: 'RSCH prompt typing 1' },
  { id: 'typewriterHitSoft', targetPeakF: SHOTS.rsch.from + 22, volume: 0.26, durationInFrames: 18, note: 'RSCH prompt typing 2' },
  { id: 'typewriterHitHard', targetPeakF: SHOTS.rsch.from + 31, volume: 0.24, durationInFrames: 18, note: 'RSCH prompt typing 3' },
  { id: 'dataScan', targetPeakF: beatF(11), volume: 0.36, durationInFrames: 82, note: 'RSCH 6-agent swarm surge' },
  { id: 'paperMoveQuick', targetPeakF: beatF(15), volume: 0.44, note: 'RSCH Master Report reveal' },
  { id: 'paperStaple', targetPeakF: beatF(17.5), volume: 0.42, note: 'RSCH Vault citation proof dock' },

  // === 02 CURR (v20..v32, f554..f886) ===
  { id: 'whooshFast', targetPeakF: SHOTS.curr.from, volume: 0.42, note: 'Bottom-push sheet into 02 CURR' },
  { id: 'pop', targetPeakF: SHOTS.curr.from + 20, volume: 0.34, note: 'CURR Uni Matrix consensus 1' },
  { id: 'pop', targetPeakF: SHOTS.curr.from + 30, volume: 0.28, note: 'CURR Uni Matrix consensus 2' },
  { id: 'pop', targetPeakF: SHOTS.curr.from + 38, volume: 0.23, note: 'CURR Uni Matrix consensus 3' },
  { id: 'sweepMetalQuick', targetPeakF: beatF(23), volume: 0.38, note: 'CURR 5-node skill map 3D glide' },
  { id: 'markerPenLine', targetPeakF: beatF(27), volume: 0.42, durationInFrames: 55, note: 'CURR Excalidraw whiteboard' },
  { id: 'transitionSnap', targetPeakF: beatF(29.5), volume: 0.46, note: 'CURR interactive 动词对齐换边机 snap' },

  // === 03 CRTV CLIMAX DROP (v32..v50, f886..f1385) ===
  // R4 HERO SLAM #1 (v32 = BGM +6dB MAIN DROP!)
  { id: 'impactMovieEpic', targetPeakF: beatF(32), volume: 0.58, note: 'R4 SLAM #1: BGM Drop into 03 CRTV Climax' },
  { id: 'cameraShutterHard', targetPeakF: beatF(35), volume: 0.54, note: 'CRTV 1:1 Seam Wipe engage' },
  { id: 'airWhooshPowerful', targetPeakF: beatF(36.2), volume: 0.48, note: 'CRTV Orange Blade fast fling 14%->80%' },
  { id: 'sweepShort', targetPeakF: beatF(39.5), volume: 0.32, note: 'CRTV Seam slow scrub return' },
  { id: 'impactZoomQuick', targetPeakF: beatF(43), volume: 0.46, note: 'CRTV Burst 1: Whale Shark Atrium' },
  { id: 'swooshQuick', targetPeakF: beatF(45), volume: 0.42, note: 'CRTV Burst 2: 3-Hall Cinema Triptych' },
  { id: 'whooshBig', targetPeakF: beatF(47), volume: 0.44, note: 'CRTV Burst 3: Golden Sunset Dome Pull-back' },

  // === 04 EXPL (v50..v64, f1385..f1772) ===
  { id: 'transitionSoft', targetPeakF: SHOTS.expl.from, volume: 0.40, note: 'Enter 04 EXPL goal card' },
  { id: 'lockDigital', targetPeakF: beatF(53), volume: 0.42, note: 'EXPL 1,016-building 3D Whitebox lock' },
  { id: 'zoomAirFast', targetPeakF: beatF(57.5), volume: 0.44, note: 'EXPL 60fps stepped Dalian coastal flight' },
  { id: 'clickCamera', targetPeakF: beatF(61.5), volume: 0.50, note: 'EXPL XHS/Review photo proof dock' },

  // === 05 ENGR (v64..v76, f1772..f2105) ===
  // BGM Breakdown at v64..v68 — clean mechanical foley cuts right through!
  { id: 'switchClickQuick', targetPeakF: SHOTS.engr.from, volume: 0.42, durationInFrames: 25, note: 'Enter 05 ENGR breakdown goal' },
  { id: 'dataScan', targetPeakF: beatF(66), volume: 0.38, durationInFrames: 64, note: 'ENGR 26-Repo ARCHIFY Blueprint sweep' },
  // BGM Drop #2 at v68 — element-level kinetic slam (respects R4 >=16-beat full-frame rule!)
  { id: 'bassHitFuturistic', targetPeakF: beatF(68), volume: 0.50, note: 'BGM Drop #2: ENGR 3-Lane Kanban surge' },
  { id: 'whooshFast', targetPeakF: beatF(71), volume: 0.40, note: 'ENGR transition to Live Verification Matrix' },
  { id: 'lockQuick', targetPeakF: beatF(72.6), volume: 0.52, note: 'ENGR Reticle Lock onto TC-TOUR-01 PASS' },
  { id: 'cameraLensShutter', targetPeakF: beatF(72.6) + 4, volume: 0.44, note: 'ENGR PASS emerald verification shutter' },

  // === FINALE & OPEN-JAW (v76..end, f2105..f2400) ===
  // Classic 3-beat phrase: riser-cine -> R4 SLAM #2 impact-deep-whoosh -> sparkle!
  { id: 'riserCine', targetPeakF: beatF(76) - 10, volume: 0.46, alignStart: true, durationInFrames: 110, note: 'Finale 5-studio group-photo build riser' },
  { id: 'whooshFast', targetPeakF: beatF(76.5), volume: 0.34, note: 'Finale cards fly-in sweep' },
  { id: 'impactDeepWhoosh', targetPeakF: beatF(78), volume: 0.62, note: 'R4 SLAM #2: REINLAB · ANALYSIS OS lockup stamp' },
  { id: 'shimmerSparkleSweep', targetPeakF: beatF(79), volume: 0.38, durationInFrames: 95, note: 'Finale Rhine orange rule sheen resolve' },
  // Open-Jaw Mechanical Aperture at v82 (f2271)
  { id: 'gearLockMetallic', targetPeakF: beatF(82), volume: 0.54, note: 'Open-Jaw mechanical shutter close/open' },
  // Split-flap flip foley ticks for 06 AUTO · 07 DATA
  { id: 'switchTap', targetPeakF: beatF(82) + 18, volume: 0.32, durationInFrames: 16, note: 'Flap tick 1' },
  { id: 'switchClickQuick', targetPeakF: beatF(82) + 27, volume: 0.30, durationInFrames: 16, note: 'Flap tick 2' },
  { id: 'switchTap', targetPeakF: beatF(82) + 36, volume: 0.28, durationInFrames: 16, note: 'Flap tick 3' },
  { id: 'switchClickQuick', targetPeakF: beatF(82) + 45, volume: 0.26, durationInFrames: 16, note: 'Flap tick 4' },
  { id: 'breakGlitchDigital', targetPeakF: beatF(84.5), volume: 0.44, durationInFrames: 42, note: 'Open-Jaw AUTO/DATA signal rupture seal' },
  { id: 'lockQuick', targetPeakF: beatF(85.2), volume: 0.42, durationInFrames: 42, note: 'Final mechanical seal latch' },
];

export const AudioTrack: React.FC<{ bgm: boolean }> = ({ bgm }) => {
  const frame = useCurrentFrame();

  // BGM envelope: instant tight 2f de-click fade-in, rides crisp at 0.34,
  // slight lift on CRTV drop & Finale, clean musical fade out on v84.5..end
  const bgmVol = interpolate(
    frame,
    [0, 3, beatF(31.5), beatF(32), beatF(63.8), beatF(64.5), beatF(67.8), beatF(68), beatF(84.5), TOTAL_FRAMES - 6],
    [0, 0.33, 0.33, 0.38, 0.38, 0.31, 0.31, 0.39, 0.38, 0],
    { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' },
  );

  return (
    <>
      {bgm && (
        <Audio
          src={staticFile(BGM_SRC)}
          startFrom={BGM_START_FROM_F}
          volume={bgmVol}
        />
      )}

      {SFX_CUES.map((cue, idx) => {
        const from = computeSfxFrom(cue);
        const maxDur = Math.min(cue.durationInFrames ?? SFX_FILES[cue.id].durF, TOTAL_FRAMES - from);
        if (maxDur <= 0) return null;
        return (
          <Sequence key={`${cue.id}-${idx}`} from={from} durationInFrames={maxDur} layout="none">
            <Audio src={staticFile(SFX_FILES[cue.id].path)} volume={cue.volume} />
          </Sequence>
        );
      })}
    </>
  );
};
