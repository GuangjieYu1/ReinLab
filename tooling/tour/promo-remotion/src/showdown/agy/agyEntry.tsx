import React from 'react';
import { Composition, registerRoot } from 'remotion';
import { AgyTrailer40, type AgyTrailer40Props } from './AgyTrailer40';
import { AudioTrack } from './sfx';
import { FPS, HEIGHT, TOTAL_FRAMES, WIDTH } from './timeline';

const AgyRoot: React.FC = () => {
  return (
    <>
      <Composition
        id="AgyTrailer40"
        component={AgyTrailer40}
        durationInFrames={TOTAL_FRAMES}
        fps={FPS}
        width={WIDTH}
        height={HEIGHT}
        defaultProps={{ bgm: true } satisfies AgyTrailer40Props}
      />
      <Composition
        id="AgyTrailer40AudioOnly"
        component={AudioTrack}
        durationInFrames={TOTAL_FRAMES}
        fps={FPS}
        width={64}
        height={64}
        defaultProps={{ bgm: false } satisfies AgyTrailer40Props}
      />
    </>
  );
};

registerRoot(AgyRoot);
