import React from 'react';
import { AbsoluteFill, Sequence } from 'remotion';
import { ink, paper, sans, Film } from './Frame';
import { Commission, Rehearse, Develop, Deliver } from './Studio';
import { Scout, Sun, Research, Cite, Learn, Board, Practice, Code, Patch, Verify } from './Labs';
import { Five, Resolve } from './Resolve';
import { beat, span } from './timeline';
import { Sound } from './Sound';

export const ASTRA_DURATION_FRAMES = 2400;
export type AstraTrailer40Props = { bgm?: boolean };

const edit: [number, React.FC][] = [
  [0, Commission],
  [9, Rehearse],
  [12, Develop],
  [20, () => <Film id="crtv-shot4-final" start={80} length={span(20, 22)} />],
  [22, () => <Film id="crtv-shot5-final" start={174} length={span(22, 24)} />],
  [24, Deliver],
  [30, Scout],
  [35, Sun],
  [40.5, Research],
  [45, Cite],
  [52, Learn],
  [57, Board],
  [60, Practice],
  [64, Code],
  [68, Patch],
  [71, Verify],
  [76, Five],
  [80, Resolve],
];

export const AstraTrailer40: React.FC<AstraTrailer40Props> = ({ bgm = true }) => (
  <AbsoluteFill style={{ fontFamily: sans, color: paper, background: ink, overflow: 'hidden' }}>
    {edit.map(([b, Shot], i) => (
      <Sequence
        key={b}
        name={Shot.name || 'Film'}
        from={beat(b)}
        durationInFrames={(edit[i + 1] ? beat(edit[i + 1][0]) : ASTRA_DURATION_FRAMES) - beat(b)}
      >
        <Shot />
      </Sequence>
    ))}
    <Sound bgm={bgm} />
  </AbsoluteFill>
);
