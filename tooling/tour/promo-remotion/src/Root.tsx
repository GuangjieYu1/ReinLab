import React from 'react';
import { Composition } from 'remotion';
import { PromoTimeline, type PromoCompProps } from './components/PromoTimeline';
import { HERO90_PLAN, SIZZLE40_PLAN } from './planData';
import {
  HERO90_FRAMES,
  SIZZLE40_FRAMES,
  VIDEO_FPS,
  VIDEO_HEIGHT,
  VIDEO_WIDTH,
} from './theme';

const Hero90Comp: React.FC<PromoCompProps> = ({ lang = 'zh', renderLayer = 'full' }) => (
  <PromoTimeline
    plan={HERO90_PLAN}
    lang={lang}
    tierLabel="90S LAUNCH FILM"
    renderLayer={renderLayer}
  />
);

const Sizzle40Comp: React.FC<PromoCompProps> = ({ lang = 'zh', renderLayer = 'full' }) => (
  <PromoTimeline
    plan={SIZZLE40_PLAN}
    lang={lang}
    tierLabel="40S SIZZLE CUT"
    isSizzle
    renderLayer={renderLayer}
  />
);

export const RemotionRoot: React.FC = () => {
  return (
    <>
      <Composition
        id="ReinLabHero90"
        component={Hero90Comp}
        durationInFrames={HERO90_FRAMES}
        fps={VIDEO_FPS}
        width={VIDEO_WIDTH}
        height={VIDEO_HEIGHT}
        defaultProps={{ lang: 'zh' as const }}
      />
      <Composition
        id="ReinLabSizzle40"
        component={Sizzle40Comp}
        durationInFrames={SIZZLE40_FRAMES}
        fps={VIDEO_FPS}
        width={VIDEO_WIDTH}
        height={VIDEO_HEIGHT}
        defaultProps={{ lang: 'zh' as const }}
      />
    </>
  );
};
