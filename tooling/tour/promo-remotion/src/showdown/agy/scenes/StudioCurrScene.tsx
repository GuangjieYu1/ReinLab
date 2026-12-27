import React from 'react';
import { AbsoluteFill, interpolate, useCurrentFrame } from 'remotion';
import { PageCam } from '../../../shotcraft/PageCam';
import { GoalCard, ProofStrip, StudioHeader } from '../components';
import { CLAMP, EASE, FONTS, SCREENS, TOKENS } from '../tokens';
import { SHOTS, localBeat } from '../timeline';

/**
 * 02 · CURR 课程台 (v20..v32, 332f = 5.53s)
 * Signature transition: Bottom-Push Alabaster Sheet Wipe (BottomPushStackWipe heavy ease-out!)
 * Beat 0..3:  Goal Card ("从零学透《古苏美尔语》") over 8-Top-Uni Scout Syllabus Matrix
 * Beat 3..7:  5-Node Skill Map steep 3D oblique PageCam glide (textbooks + prerequisite lines)
 * Beat 7..9.5: Live Excalidraw Whiteboard diagram (02-curr-deeplearn)
 * Beat 9.5..12: Snap-wipe into Isometric Interactive Principle Machine "动词对齐换边机" (02-curr-interactive)
 */
export const StudioCurrScene: React.FC = () => {
  const frame = useCurrentFrame();

  const bSkillmap = localBeat(SHOTS.curr, 23); // ~83
  const bWhiteboard = localBeat(SHOTS.curr, 27); // ~194
  const bInteractive = localBeat(SHOTS.curr, 29.5); // ~263

  // Bottom-push architectural sheet entrance (0..18f, heavy ease-out)
  const pushY = interpolate(frame, [0, 18], [1080, 0], { ...CLAMP, easing: EASE.heavyOut });

  // Vertical curtain reveal from Whiteboard -> Interactive Machine at bInteractive
  const interactiveReveal = interpolate(frame, [bInteractive, bInteractive + 14], [0, 100], {
    ...CLAMP,
    easing: EASE.outExpo,
  });

  const skillTagIn = interpolate(frame, [bSkillmap + 2, bSkillmap + 16], [0, 1], {
    ...CLAMP,
    easing: EASE.outExpo,
  });

  return (
    <AbsoluteFill style={{ background: TOKENS.alabaster, overflow: 'hidden' }}>
      <AbsoluteFill style={{ transform: `translateY(${pushY}px)` }}>
        {/* Phase 1 (0..bSkillmap): 8-Top-Uni Curated Library & Scout Matrix */}
        {frame < bSkillmap && (
          <PageCam
            src={SCREENS.currScout}
            pageH={1080}
            frame={frame}
            ease={EASE.camSmooth}
            keys={[
              { frame: 0, cx: 960, cy: 620, zoom: 1.05, rotX: 0, rotY: 0, persp: 1600 },
              { frame: bSkillmap, cx: 900, cy: 690, zoom: 1.16, rotX: 3, rotY: 0, persp: 1600 },
            ]}
          />
        )}

        {/* Phase 2 (bSkillmap..bWhiteboard): 5-Node Skill Map 3D Oblique Sweep */}
        {frame >= bSkillmap && frame < bWhiteboard && (
          <PageCam
            src={SCREENS.currSkillmap}
            pageH={1080}
            frame={frame - bSkillmap}
            ease={EASE.camSmooth}
            keys={[
              { frame: 0, cx: 610, cy: 480, zoom: 1.38, rotX: 11, rotY: 8, persp: 1450 },
              { frame: 58, cx: 900, cy: 540, zoom: 1.18, rotX: 6, rotY: 0, persp: 1450 },
              { frame: bWhiteboard - bSkillmap, cx: 1180, cy: 520, zoom: 1.14, rotX: 3, rotY: -5, persp: 1450 },
            ]}
          />
        )}

        {/* Phase 3 (bWhiteboard..end): Excalidraw Whiteboard -> Isometric 动词对齐换边机 */}
        {frame >= bWhiteboard && (
          <AbsoluteFill>
            <PageCam
              src={SCREENS.currDeeplearn}
              pageH={1080}
              frame={frame - bWhiteboard}
              ease={EASE.camSmooth}
              keys={[
                { frame: 0, cx: 800, cy: 520, zoom: 1.24, rotX: 2, rotY: 2, persp: 1600 },
                { frame: 75, cx: 830, cy: 520, zoom: 1.15, rotX: 0, rotY: 0, persp: 1600 },
              ]}
            />

            {frame >= bInteractive && (
              <AbsoluteFill
                style={{
                  clipPath: `inset(0 ${100 - interactiveReveal}% 0 0)`,
                }}
              >
                <PageCam
                  src={SCREENS.currInteractive}
                  pageH={1080}
                  frame={frame - bInteractive}
                  ease={EASE.outExpo}
                  keys={[
                    { frame: 0, cx: 690, cy: 385, zoom: 1.40, rotX: 3, rotY: -3, persp: 1600 },
                    { frame: 68, cx: 705, cy: 405, zoom: 1.28, rotX: 0, rotY: 0, persp: 1600 },
                  ]}
                />
              </AbsoluteFill>
            )}

            {/* Orange precision seam line during whiteboard -> interactive wipe */}
            {frame >= bInteractive && interactiveReveal < 99.5 && (
              <div
                style={{
                  position: 'absolute',
                  top: 0,
                  bottom: 0,
                  left: `${interactiveReveal}%`,
                  width: 6,
                  background: TOKENS.orange,
                  boxShadow: '0 0 24px rgba(255, 106, 0, 0.7)',
                  zIndex: 35,
                }}
              />
            )}
          </AbsoluteFill>
        )}

        {/* Context telemetry pill (top-right) */}
        {frame >= bSkillmap && (
          <div
            style={{
              position: 'absolute',
              top: 34,
              right: 40,
              zIndex: 42,
              background: TOKENS.obsidian,
              border: '1.5px solid rgba(255,255,255,0.18)',
              borderRight: `6px solid ${TOKENS.orange}`,
              padding: '14px 26px',
              opacity: skillTagIn,
              transform: `translateX(${(1 - skillTagIn) * 36}px)`,
              boxShadow: '0 16px 40px rgba(0,0,0,0.28)',
              fontFamily: FONTS.sans,
              fontSize: 34,
              fontWeight: 800,
              color: '#FFFFFF',
            }}
          >
            {frame < bWhiteboard
              ? '8 所名校课纲共识 · 5 阶解锁地图'
              : frame < bInteractive
                ? 'EXCALIDRAW 交互白板精讲'
                : '交互原理机 · 动词对齐换边机'}
          </div>
        )}

        <StudioHeader index="02" code="CURR" titleZh="课程工作台" frame={frame} />

        <GoalCard
          studioTag="02 CURR"
          intentLabel="学习目标"
          goalText="从零学透《古苏美尔语》"
          subTags={['Penn / 芝大 / 剑桥 8 校对齐', '5 阶技能地图', '白板 + 交互解剖机']}
          exitAt={bSkillmap - 12}
          frame={frame}
        />

        <ProofStrip
          eyebrow="CURR // ACTIVE MASTERY"
          headline="名校课纲 + 交互原理机，上手即通"
          metrics={[
            { label: '8 校课纲' },
            { label: '白板 + 换边机', accent: 'orange' },
            { label: '闭卷考核' },
          ]}
          enterAt={bWhiteboard + 6}
          frame={frame}
        />
      </AbsoluteFill>
    </AbsoluteFill>
  );
};
