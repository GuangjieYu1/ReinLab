import React from 'react';
import { AbsoluteFill, Easing, OffthreadVideo, Sequence, interpolate, staticFile, useCurrentFrame } from 'remotion';
import { PageCam } from '../../../shotcraft/PageCam';
import { CLAMP, CLIPS, EASE, FONTS, SCREENS, TOKENS } from '../tokens';
import { SHOTS, localBeat } from '../timeline';

const LAB_PILLS = [
  { num: '01', code: 'RSCH', zh: '研究' },
  { num: '02', code: 'CURR', zh: '课程' },
  { num: '03', code: 'CRTV', zh: '创作' },
  { num: '04', code: 'EXPL', zh: '探索' },
  { num: '05', code: 'ENGR', zh: '工程' },
] as const;

/**
 * Stark Obsidian Editorial Punch Card — adapted from `CardFootageCadence.tsx` (1.06 -> 1.0 out-cubic micro settle).
 */
const PunchCard: React.FC<{
  eyebrow: string;
  word: string;
  local: number;
  underlineColor?: string;
}> = ({ eyebrow, word, local, underlineColor = TOKENS.orange }) => {
  const scale = interpolate(local, [0, 10], [1.06, 1], { ...CLAMP, easing: Easing.out(Easing.cubic) });
  const ruleW = interpolate(local, [0, 12], [0, 560], { ...CLAMP, easing: EASE.outExpo });

  return (
    <AbsoluteFill
      style={{
        background: TOKENS.obsidian,
        justifyContent: 'center',
        alignItems: 'center',
      }}
    >
      {/* Subtle architectural drafting grid */}
      <div
        style={{
          position: 'absolute',
          inset: 0,
          backgroundImage:
            'linear-gradient(to right, rgba(255,255,255,0.035) 1px, transparent 1px), linear-gradient(to bottom, rgba(255,255,255,0.035) 1px, transparent 1px)',
          backgroundSize: '80px 80px',
        }}
      />
      <div
        style={{
          transform: `scale(${scale})`,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 22,
        }}
      >
        <div
          style={{
            fontFamily: FONTS.mono,
            fontSize: 34,
            fontWeight: 700,
            color: TOKENS.orangeBright,
            letterSpacing: '0.24em',
          }}
        >
          {eyebrow}
        </div>
        <div
          style={{
            fontFamily: FONTS.sans,
            fontSize: 162,
            fontWeight: 900,
            color: '#FFFFFF',
            letterSpacing: '0.02em',
            lineHeight: 1.02,
          }}
        >
          {word}
        </div>
        <div
          style={{
            width: ruleW,
            height: 12,
            background: underlineColor,
          }}
        />
      </div>
    </AbsoluteFill>
  );
};

export const ColdOpenScene: React.FC = () => {
  const frame = useCurrentFrame();

  const b1 = localBeat(SHOTS.coldOpen, 1); // ~28
  const b2 = localBeat(SHOTS.coldOpen, 2); // ~55
  const b3 = localBeat(SHOTS.coldOpen, 3); // ~83
  const b4 = localBeat(SHOTS.coldOpen, 4); // ~111
  const b5 = localBeat(SHOTS.coldOpen, 5); // ~138

  // Beat 0..1: Live 6-agent Swarm UI already executing — ZERO slow warm-up!
  if (frame < b1) {
    return (
      <AbsoluteFill style={{ background: TOKENS.alabaster }}>
        <PageCam
          src={SCREENS.rschSwarm}
          pageH={1080}
          frame={frame}
          keys={[
            { frame: 0, cx: 740, cy: 520, zoom: 1.24, rotX: 4, rotY: 5, persp: 1600 },
            { frame: b1, cx: 820, cy: 500, zoom: 1.34, rotX: 2, rotY: 2, persp: 1600 },
          ]}
        />
        <div
          style={{
            position: 'absolute',
            left: 52,
            bottom: 48,
            background: TOKENS.obsidian,
            borderLeft: `6px solid ${TOKENS.orange}`,
            padding: '14px 28px',
            fontFamily: FONTS.mono,
            fontSize: 34,
            fontWeight: 800,
            color: '#FFFFFF',
            letterSpacing: '0.08em',
          }}
        >
          01 RSCH // 6-AGENT SWARM ACTIVE
        </div>
      </AbsoluteFill>
    );
  }

  // Beat 1..2: Stark Punch Card — 一句目标
  if (frame < b2) {
    return <PunchCard eyebrow="INPUT // ONE GOAL" word="一句目标" local={frame - b1} />;
  }

  // Beat 2..3: Explosive true-60fps Whale Shark Atrium cinema clip!
  if (frame < b3) {
    return (
      <AbsoluteFill style={{ background: TOKENS.obsidian }}>
        <Sequence from={b2} durationInFrames={b3 - b2 + 4} layout="none">
          <OffthreadVideo
            src={staticFile(CLIPS.crtvShot5Final)}
            startFrom={50}
            playbackRate={1}
            muted
            style={{ width: 1920, height: 1080, objectFit: 'cover' }}
          />
        </Sequence>
        <div
          style={{
            position: 'absolute',
            left: 52,
            bottom: 48,
            background: 'rgba(10,11,13,0.88)',
            borderLeft: `6px solid ${TOKENS.orange}`,
            padding: '14px 28px',
            fontFamily: FONTS.mono,
            fontSize: 34,
            fontWeight: 800,
            color: '#FFFFFF',
            letterSpacing: '0.08em',
          }}
        >
          03 CRTV // 1:1 实拍级成片直出
        </div>
      </AbsoluteFill>
    );
  }

  // Beat 3..4: Stark Punch Card — 自主交付
  if (frame < b4) {
    return <PunchCard eyebrow="OUTPUT // READY TO USE" word="自主交付" local={frame - b3} />;
  }

  // Beat 4..8 (1.85s): Archive Möbius Wall hero pull-back + ReinLab 5-Studio Command Strip!
  const local4 = frame - b4;
  const badgeEnter = interpolate(local4, [6, 22], [0, 1], { ...CLAMP, easing: EASE.outExpo });

  return (
    <AbsoluteFill style={{ background: TOKENS.alabaster }}>
      <PageCam
        src={SCREENS.archiveWall}
        pageH={1080}
        frame={local4}
        ease={EASE.outExpo}
        keys={[
          { frame: 0, cx: 880, cy: 490, zoom: 1.24, rotX: 5, rotY: -6, persp: 1600 },
          { frame: 36, cx: 960, cy: 540, zoom: 1.0, rotX: 0, rotY: 0, persp: 1600 },
          { frame: 120, cx: 960, cy: 540, zoom: 1.02, rotX: 0, rotY: 0, persp: 1600 },
        ]}
      />

      {/* Crisp top-center/right thesis plate (never overlaps top-left RHINE LAB logo!) */}
      <div
        style={{
          position: 'absolute',
          top: 42,
          right: 48,
          background: TOKENS.obsidian,
          borderLeft: `8px solid ${TOKENS.orange}`,
          padding: '22px 38px',
          boxShadow: '0 22px 54px rgba(0, 0, 0, 0.24)',
          opacity: badgeEnter,
          transform: `translateY(${(1 - badgeEnter) * -22}px)`,
        }}
      >
        <div
          style={{
            fontFamily: FONTS.mono,
            fontSize: 30,
            fontWeight: 700,
            color: TOKENS.orangeBright,
            letterSpacing: '0.16em',
            marginBottom: 6,
          }}
        >
          REINLAB · ANALYSIS OS
        </div>
        <div
          style={{
            fontFamily: FONTS.sans,
            fontSize: 58,
            fontWeight: 900,
            color: '#FFFFFF',
            letterSpacing: '-0.015em',
            lineHeight: 1.1,
          }}
        >
          五大专业 AI 工作台
        </div>
      </div>

      {/* Bottom 5-Studio Command Strip — staggered crisp lock-in on beat v5 */}
      <div
        style={{
          position: 'absolute',
          left: 48,
          right: 48,
          bottom: 42,
          display: 'flex',
          gap: 14,
        }}
      >
        {LAB_PILLS.map((lab, idx) => {
          const start = b5 - b4 + idx * 6;
          const p = interpolate(local4, [start - 4, start + 10], [0, 1], {
            ...CLAMP,
            easing: EASE.outExpo,
          });
          return (
            <div
              key={lab.code}
              style={{
                flex: 1,
                background: TOKENS.obsidian,
                border: '1.5px solid rgba(255,255,255,0.16)',
                borderTop: `5px solid ${idx === 0 ? TOKENS.orange : 'rgba(255,255,255,0.3)'}`,
                padding: '18px 22px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                boxShadow: '0 16px 38px rgba(0, 0, 0, 0.26)',
                opacity: p,
                transform: `translateY(${(1 - p) * 28}px)`,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 10 }}>
                <span
                  style={{
                    fontFamily: FONTS.mono,
                    fontSize: 30,
                    fontWeight: 800,
                    color: TOKENS.orange,
                  }}
                >
                  {lab.num}
                </span>
                <span
                  style={{
                    fontFamily: FONTS.mono,
                    fontSize: 32,
                    fontWeight: 800,
                    color: '#FFFFFF',
                  }}
                >
                  {lab.code}
                </span>
              </div>
              <span
                style={{
                  fontFamily: FONTS.sans,
                  fontSize: 34,
                  fontWeight: 700,
                  color: 'rgba(255,255,255,0.88)',
                }}
              >
                {lab.zh}
              </span>
            </div>
          );
        })}
      </div>
    </AbsoluteFill>
  );
};
