import React from 'react';
import { Composition, registerRoot } from 'remotion';
import { AstraTrailer40, ASTRA_DURATION_FRAMES } from './AstraTrailer40';

const AstraRoot: React.FC = () => (
  <Composition
    id="AstraTrailer40"
    component={AstraTrailer40}
    width={1920}
    height={1080}
    fps={60}
    durationInFrames={ASTRA_DURATION_FRAMES}
    defaultProps={{ bgm: true }}
  />
);

registerRoot(AstraRoot);
