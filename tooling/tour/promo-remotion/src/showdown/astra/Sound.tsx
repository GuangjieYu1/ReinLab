import React from 'react';
import { Audio, Sequence, staticFile, interpolate } from 'remotion';
import manifest from '../../../public/showdown/manifest.json';
import { beat, music, OUTPUT_AUDIO_OFFSET_F, trim } from './timeline';
import { unit } from './Frame';

// Beat, fine adjustment (frames), material, level, optional gate in frames.
const cues: [number, number, string, number, number?][] = [
  [0, 5, 'typewriter-hit-hard', 0.33],
  [0, 10, 'typewriter-hit-soft', 0.26],
  [0, 15, 'typewriter-hit-hard', 0.21],
  [0, 20, 'typewriter-hit-soft', 0.18],
  [4, 0, 'lock-quick', 0.32],
  [5, 0, 'zoom-air-fast', 0.29],
  [6, 0, 'gear-lock-metallic', 0.22],
  [9, 0, 'transition-soft', 0.25],
  [12, 0, 'camera-lens-shutter', 0.23],
  [13, 4, 'swoosh-quick', 0.24],
  [14, 8, 'switch-tap', 0.26],
  [16, 0, 'impact-cine-big', 0.33],
  [18, 9, 'sweep-metal-quick', 0.2],
  [20, 0, 'camera-shutter-hard', 0.31],
  [22, 0, 'sweep-short', 0.17],
  [24, 0, 'whoosh-big', 0.22],
  [26, 3, 'transition-snap', 0.27],
  [28, 0, 'switch-click-quick', 0.32],
  [30, 0, 'air-whoosh-powerful', 0.21],
  [35, 0, 'click-camera', 0.46],
  [36, 15, 'lock-quick', 0.25],
  [40.5, 0, 'impact-zoom-quick', 0.25],
  [41.5, 0, 'paper-move-quick', 0.23],
  [42.5, 0, 'paper-staple', 0.2],
  [45, 0, 'paper-move-quick', 0.3],
  [47.5, 0, 'switch-tap', 0.26],
  [48, 4, 'transition-soft', 0.21],
  [52, 0, 'whoosh-fast', 0.24],
  [53, 3, 'marker-pen-line', 0.18, 63],
  [57, 7, 'marker-pen-line', 0.34, 50],
  [60, 0, 'paper-move-quick', 0.26],
  [61.5, 0, 'switch-click-quick', 0.3],
  [64, 0, 'bass-hit-futuristic', 0.28],
  [64, 10, 'data-scan', 0.13, 84],
  [68, 0, 'sweep-short', 0.24],
  [70, 0, 'lock-quick', 0.26],
  [71, 0, 'transition-snap', 0.2],
  [72, 8, 'gear-lock-metallic', 0.29],
  [76, 0, 'riser-cine', 0.23],
  [76, 17, 'whoosh-fast', 0.18],
  [80, 0, 'impact-deep-whoosh', 0.43],
  [80, 40, 'shimmer-sparkle-sweep', 0.13],
  [82, 0, 'switch-tap', 0.18],
];

const pins = cues.map(([b, offset, id, gain, gate]) => {
  const src = manifest.sfx.find((s) => s.id === id);
  if (!src) throw Error(id);
  const targetPeakF = beat(b) + offset;
  const from = Math.max(0, Math.round(targetPeakF - src.peakLagFramesAt60fps - OUTPUT_AUDIO_OFFSET_F));
  const length = Math.min(gate ?? Infinity, src.durationFramesAt60fps, 2400 - from);
  return { from, length, gain, path: src.path, fade: from + length === 2400 ? 36 : length < 55 ? 5 : 12 };
});
const bed = (f: number) =>
  interpolate(
    f,
    [0, 7, beat(14), beat(16), beat(74), beat(79), beat(80), 2399],
    [0, 0.63, 0.63, 0.43, 0.43, 0.39, 0.31, 0],
    { extrapolateRight: 'clamp', extrapolateLeft: 'clamp' },
  );
export const Sound: React.FC<{ bgm: boolean }> = ({ bgm }) => (
  <>
    {bgm && <Audio src={staticFile(music.path)} trimBefore={trim} volume={bed} />}
    {pins.map(({ from, length, path, gain, fade }, i) => (
      <Sequence key={i} from={from} durationInFrames={length} layout="none">
        <Audio src={staticFile(path)} volume={(f) => gain * unit((length - 1 - f) / fade)} />
      </Sequence>
    ))}
  </>
);
