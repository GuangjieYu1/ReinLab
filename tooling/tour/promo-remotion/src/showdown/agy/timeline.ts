/**
 * Master 130.00 BPM Beat-Locked Timeline for Agy's 40.000s (2,400f @ 60fps) Trailer.
 *
 * BGM: `showdown/audio/bgm/cat-walk.mp3` (130.00 BPM, tightest 2.95ms median grid residual).
 * Waveform-verified true downbeats (50ms RMS + peak analysis):
 *   - True groove start downbeat: 14.786s -> BGM_START_FROM_F = 887 (14.7833s)
 *   - Main Drop #1 (+6dB -> -4.6dB): 29.555s = vBeat 32 (f886, 14.77s) -> 03 CRTV CLIMAX
 *   - 4-Beat Breakdown (drops to -42dB): 44.32..46.12s = vBeat 64..68 (f1772..1883) -> 05 ENGR Intent + Blueprint
 *   - Final Drop #2 (-42dB -> -4.5dB): 46.171s = vBeat 68 (f1883, 31.38s) -> 05 ENGR Kanban + PASS Lock
 *   - Finale Brand Stamp: vBeat 78 (f2160, 36.00s) -> REINLAB · ANALYSIS OS (holds 1.85s)
 *   - Open-Jaw Cliffhanger: vBeat 82 (f2271, 37.85s..40.00s) -> Möbius ∞ + 06 AUTO · 07 DATA
 */

export const FPS = 60;
export const WIDTH = 1920;
export const HEIGHT = 1080;
export const TOTAL_FRAMES = 2400; // exact 40.000s

export const BGM_SRC = 'showdown/audio/bgm/cat-walk.mp3';
export const BGM_START_FROM_F = 887; // 14.7833s in source audio -> exact true downbeat #1

export const BPM = 130.0;
export const BEAT_INT = 60 / BPM; // 0.46153846s = 27.6923f @ 60fps
export const SOURCE_BEAT0 = 0.0027; // 14.786 - 14.7833s (source真值, never mutate)

/**
 * Output AAC encoder priming offset measured on Remotion 4.0.484 + AAC 48kHz MP4 @ 60fps.
 * Initial theoretical value: 2048 / 48000 = 0.04267s (2.56f @ 60fps).
 * Verified via post-render numpy cross-correlation on actual render output!
 */
export const OUTPUT_AUDIO_OFFSET_SEC = 0.04267;
export const OUTPUT_AUDIO_OFFSET_F = OUTPUT_AUDIO_OFFSET_SEC * FPS;

/** Visual beat timestamp in seconds (floating point, rounded only at Remotion frame edge). */
export const beatT = (n: number): number => SOURCE_BEAT0 + n * BEAT_INT;

/** Video frame index corresponding to beat `n` (0-indexed from true downbeat at 0.00s). */
export const beatF = (n: number): number => Math.round(beatT(n) * FPS);

/** Convert a beat count to frame duration. */
export const beatsToF = (n: number): number => Math.round(n * BEAT_INT * FPS);

export type ShotSpan = {
  readonly from: number;
  readonly to: number;
  readonly duration: number;
  readonly startBeat: number;
  readonly endBeat: number;
};

const span = (startBeat: number, endBeat: number, toOverride?: number): ShotSpan => {
  const from = startBeat === 0 ? 0 : beatF(startBeat);
  const to = toOverride ?? beatF(endBeat);
  return { from, to, duration: to - from, startBeat, endBeat };
};

export const SHOTS = {
  /** 0.00s..3.69s (v0..v8): Kinetic CardFootageCadence hook + Archive Wall 5-studio reveal */
  coldOpen: span(0, 8),
  /** 3.69s..9.23s (v8..v20): 01 RSCH — Goal -> 6-Agent Swarm Bus -> Master Report + Vault */
  rsch: span(8, 20),
  /** 9.23s..14.77s (v20..v32): 02 CURR — Goal + Uni Matrix -> 5-Node Skill Map -> Excalidraw + Interactive Machine */
  curr: span(20, 32),
  /** 14.77s..23.08s (v32..v50): 03 CRTV CLIMAX DROP — 3D Viewport -> 1:1 Seam Wipe -> Whale Shark / Triptych / Sunset */
  crtv: span(32, 50),
  /** 23.08s..29.54s (v50..v64): 04 EXPL — Goal -> 1,016-Bldg 3D Whitebox -> 60fps Stepped Coastal Flight + Review */
  expl: span(50, 64),
  /** 29.54s..35.08s (v64..v76): 05 ENGR — Breakdown Goal + 26-Repo Blueprint -> Drop #2 Kanban -> Reticle PASS Lock */
  engr: span(64, 76),
  /** 35.08s..40.00s (v76..end): 5-Studio Convergence + REINLAB Lockup (1.85s) -> Mechanical Aperture Möbius ∞ Open-Jaw */
  finale: span(76, 86.67, TOTAL_FRAMES),
} as const;

export const localBeat = (shot: ShotSpan, absBeat: number): number => beatF(absBeat) - shot.from;
