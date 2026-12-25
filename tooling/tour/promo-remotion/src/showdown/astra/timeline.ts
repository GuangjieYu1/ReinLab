import manifest from '../../../public/showdown/manifest.json';

// The edit opens halfway between beats 46 and 47. The bass enters on 62½
// and drops out on 126½, leaving the wordmark alone with the reverb.
export const music = manifest.bgm.find((t) => t.id === 'cat-walk')!;
export const OUTPUT_AUDIO_OFFSET_F = 2.56;
export const trim = Math.round(60 * (music.t0Sec + 46.5 * music.beatPeriodSec) + OUTPUT_AUDIO_OFFSET_F);
export const beat = (b: number) => Math.round(b * music.beatPeriodSec * 60);
export const span = (a: number, b: number) => beat(b) - beat(a);

export const screen = (id: string) => {
  const item = manifest.screens.find((s) => s.id === id);
  if (!item || item.dpr !== 2) throw Error(id);
  return item.path;
};

export const clip = (id: string, start: number, length: number) => {
  const item = manifest.clips.find((c) => c.id === id + '-60fps');
  if (!item || item.fps !== 60 || start < 0 || start + length > item.frames) throw Error(id);
  return item.path;
};
