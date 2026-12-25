import React from 'react';
import { AbsoluteFill, OffthreadVideo, Sequence, interpolate, staticFile, useCurrentFrame } from 'remotion';
import { PageCam } from '../../../shotcraft/PageCam';
import { GoalCard, ProofStrip, ReticleLock, StudioHeader } from '../components';
import { CLAMP, CLIPS, EASE, FONTS, SCREENS, TOKENS } from '../tokens';
import { SHOTS, localBeat } from '../timeline';

/**
 * 05 · ENGR 工程台 (v64..v76, 333f = 5.55s)
 * Musical Synergy:
 *   v64..v68 (0..111f)   = BGM 4-BEAT BREAKDOWN -> Goal Card + 26-Repo ARCHIFY Blueprint + Explainer PiP!
 *   v68..v76 (111..333f) = BGM FINAL DROP #2 -> 3-Lane Autonomous Kanban -> ReticleLock onto Signed-In 1,259-Cell PASS!
 */
export const StudioEngrScene: React.FC = () => {
  const frame = useCurrentFrame();

  const bBlueprint = localBeat(SHOTS.engr, 66); // ~55
  const bKanban = localBeat(SHOTS.engr, 68); // ~111 (BGM Final Drop #2!)
  const bPass = localBeat(SHOTS.engr, 71); // ~194
  const bReticleLock = localBeat(SHOTS.engr, 72.6) - bPass; // ~44 local frames into PASS

  const explainerIn = interpolate(frame, [bBlueprint + 4, bBlueprint + 18], [0, 1], {
    ...CLAMP,
    easing: EASE.outExpo,
  });

  return (
    <AbsoluteFill style={{ background: TOKENS.alabaster, overflow: 'hidden' }}>
      {/* Phase 1 (0..bKanban): 26-Repo ARCHIFY Blueprint during BGM breakdown */}
      {frame < bKanban && (
        <AbsoluteFill>
          <PageCam
            src={SCREENS.engrBlueprint}
            pageH={1080}
            frame={frame}
            ease={EASE.camSmooth}
            keys={[
              { frame: 0, cx: 960, cy: 520, zoom: 1.04, rotX: 0, rotY: 0, persp: 1600 },
              { frame: bBlueprint, cx: 680, cy: 480, zoom: 1.24, rotX: 4, rotY: 6, persp: 1500 },
              { frame: bKanban, cx: 1240, cy: 510, zoom: 1.18, rotX: 3, rotY: -5, persp: 1500 },
            ]}
          />

          {/* Compact kinetic architecture explainer PiP dock during Blueprint */}
          {frame >= bBlueprint && (
            <div
              style={{
                position: 'absolute',
                right: 40,
                bottom: 40,
                width: 560,
                height: 315,
                zIndex: 42,
                background: TOKENS.obsidian,
                border: `2px solid ${TOKENS.orange}`,
                boxShadow: '0 24px 64px rgba(0, 0, 0, 0.48)',
                overflow: 'hidden',
                transform: `translateY(${(1 - explainerIn) * 60}px)`,
                opacity: explainerIn,
              }}
            >
              <Sequence from={bBlueprint} durationInFrames={bKanban - bBlueprint + 4} layout="none">
                <OffthreadVideo
                  src={staticFile(CLIPS.engrExplainer)}
                  startFrom={12}
                  playbackRate={1}
                  muted
                  style={{ width: 560, height: 315, objectFit: 'cover' }}
                />
              </Sequence>
            </div>
          )}

          {/* Blueprint telemetry tag */}
          {frame >= bBlueprint && (
            <div
              style={{
                position: 'absolute',
                top: 34,
                right: 40,
                zIndex: 42,
                background: TOKENS.obsidian,
                borderRight: `6px solid ${TOKENS.orange}`,
                padding: '14px 26px',
                fontFamily: FONTS.mono,
                fontSize: 34,
                fontWeight: 800,
                color: '#FFFFFF',
                boxShadow: '0 16px 40px rgba(0,0,0,0.3)',
              }}
            >
              26 REPOS · 44 链路 · 2,312 FILES
            </div>
          )}
        </AbsoluteFill>
      )}

      {/* Phase 2 (bKanban..bPass): BGM DROP #2 -> 3-Lane Autonomous Kanban */}
      {frame >= bKanban && frame < bPass && (
        <AbsoluteFill>
          <PageCam
            src={SCREENS.engrKanban}
            pageH={1080}
            frame={frame - bKanban}
            ease={EASE.outExpo}
            keys={[
              { frame: 0, cx: 1180, cy: 480, zoom: 1.24, rotX: 5, rotY: -6, persp: 1500 },
              { frame: bPass - bKanban, cx: 1290, cy: 420, zoom: 1.32, rotX: 2, rotY: -2, persp: 1500 },
            ]}
          />
          <div
            style={{
              position: 'absolute',
              top: 34,
              right: 40,
              zIndex: 42,
              background: TOKENS.obsidian,
              borderRight: `6px solid ${TOKENS.orange}`,
              padding: '14px 26px',
              fontFamily: FONTS.sans,
              fontSize: 34,
              fontWeight: 800,
              color: '#FFFFFF',
              boxShadow: '0 16px 40px rgba(0,0,0,0.3)',
            }}
          >
            TSK-231 · 自动改码 · 构建 · PUSH
          </div>
        </AbsoluteFill>
      )}

      {/* Phase 3 (bPass..end): Signed-In Live 1,259-Cell Admin Matrix + Page-Space ReticleLock on TC-TOUR-01 PASS */}
      {frame >= bPass && (
        <AbsoluteFill>
          <PageCam
            src={SCREENS.engrPass}
            pageH={1080}
            frame={frame - bPass}
            ease={EASE.camSmooth}
            keys={[
              { frame: 0, cx: 980, cy: 520, zoom: 1.0, rotX: 0, rotY: 0, persp: 1600 },
              { frame: 48, cx: 1090, cy: 455, zoom: 1.06, rotX: 1, rotY: -1.5, persp: 1600 },
              { frame: 145, cx: 1105, cy: 460, zoom: 1.07, rotX: 0, rotY: 0, persp: 1600 },
            ]}
          >
            {/* Page-space ReticleLock aligned to exact TC-TOUR-01 PASS card in 05-engr-pass.png (C3 + Q9!) */}
            <ReticleLock
              x={1208}
              y={174}
              w={670}
              h={256}
              flyInStart={12}
              lockFrame={bReticleLock}
              tagText="TC-TOUR-01 自动验收通过"
              color={TOKENS.emerald}
              frame={frame - bPass}
            />
          </PageCam>
        </AbsoluteFill>
      )}

      <StudioHeader index="05" code="ENGR" titleZh="工程工作台" frame={frame} />

      <GoalCard
        studioTag="05 ENGR"
        intentLabel="研发交付目标"
        goalText="26 仓文旅平台 · 自动改单验收"
        subTags={['ARCHIFY 26 仓蓝图', '三泳道自主改码', '实机登录验收 PASS']}
        exitAt={bBlueprint - 8}
        frame={frame}
      />

      <ProofStrip
        eyebrow="ENGR // LIVE VERIFIED"
        headline="改码构建 · 实机验收直接通过"
        metrics={[
          { label: '26 仓协同' },
          { label: '1,259 格实测' },
          { label: 'TC-TOUR-01 通过', accent: 'emerald' },
        ]}
        accentColor={TOKENS.emerald}
        enterAt={bPass + 34}
        frame={frame}
      />
    </AbsoluteFill>
  );
};
