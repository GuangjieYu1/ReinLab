import React from 'react';
import { AbsoluteFill, Easing, Img, interpolate, staticFile, useCurrentFrame } from 'remotion';
import { PageCam } from '../../../shotcraft/PageCam';
import { MobiusWireframe } from '../MobiusWireframe';
import { SplitFlapRow } from '../components';
import { CLAMP, EASE, FONTS, SCREENS, TOKENS } from '../tokens';
import { SHOTS, localBeat } from '../timeline';

/**
 * Finale + Open-Jaw Cliffhanger (v76..end, f2105..f2400, 295f = 4.92s)
 *
 * PART A (0..166f, v76..v82, 2.77s) — Peak-Energy 5-Studio Group-Photo Convergence (OutroGroupPhotoLaunch):
 *   - All 5 live studio cards fly in from 4 edges with spring overshoot & landing rim glow
 *   - v78 (local 55f): R4 SLAM #2 -> REINLAB · ANALYSIS OS wordmark stamps center-stage + expanding orange rule
 *   - Holds completely settled > 1.25s (R1!)
 *
 * PART B (166..295f, v82..end, 2.15s) — Mechanical Aperture + 60fps 3D Möbius ∞ Open-Jaw Cliffhanger:
 *   - Twin Obsidian mechanical blades snap-close & iris-open cleanly on v82
 *   - Deterministic 60fps SVG port of sampleLocalMobius() glowing Rhine Orange wireframe ∞
 *   - SplitFlapRow flips into "06 AUTO  07 DATA" + "CONVERGING // STANDING BY" + subtle scan-slice glitch seal
 */

type GroupTile = {
  readonly id: string;
  readonly tag: string;
  readonly src: string;
  readonly cx: number;
  readonly cy: number;
  readonly w: number;
  readonly h: number;
  readonly rot: number;
  readonly dx: number;
  readonly dy: number;
  readonly cue: number;
};

const GROUP_TILES: readonly GroupTile[] = [
  { id: 'rsch', tag: '01 RSCH', src: SCREENS.rschMaster, cx: 290, cy: 230, w: 460, h: 258, rot: -5, dx: -520, dy: -160, cue: 4 },
  { id: 'curr', tag: '02 CURR', src: SCREENS.currSkillmap, cx: 1630, cy: 230, w: 460, h: 258, rot: 4.5, dx: 520, dy: -160, cue: 10 },
  { id: 'crtv', tag: '03 CRTV', src: SCREENS.crtv3dDirector, cx: 960, cy: 145, w: 480, h: 270, rot: -1.2, dx: 0, dy: -360, cue: 16 },
  { id: 'expl', tag: '04 EXPL', src: SCREENS.explWhitebox, cx: 310, cy: 860, w: 460, h: 258, rot: 4, dx: -520, dy: 260, cue: 22 },
  { id: 'engr', tag: '05 ENGR', src: SCREENS.engrPass, cx: 1610, cy: 860, w: 460, h: 258, rot: -4, dx: 520, dy: 260, cue: 28 },
];

// 20 deterministic floating precision motes (zero Math.random!)
const MOTES = Array.from({ length: 20 }, (_, i) => ({
  x: (i * 439 + 137) % 1920,
  y0: (i * 613 + 271) % 1080,
  rise: 0.45 + (i % 5) * 0.14,
  swayAmp: 10 + (i % 4) * 5,
  swayFreq: 0.018 + (i % 3) * 0.006,
  phase: (i * 0.83) % (Math.PI * 2),
  size: 3 + (i % 3),
  opacity: 0.22 + ((i * 7) % 5) * 0.06,
}));

const BRAND_LETTERS = 'REINLAB'.split('');
const ONLINE_CODES = ['01 RSCH', '02 CURR', '03 CRTV', '04 EXPL', '05 ENGR'] as const;

export const FinaleOpenJawScene: React.FC = () => {
  const frame = useCurrentFrame();

  const bStamp = localBeat(SHOTS.finale, 78); // ~55 (R4 SLAM #2!)
  const bOpenJaw = localBeat(SHOTS.finale, 82); // ~166 (Mechanical Aperture!)
  const bGlitch = localBeat(SHOTS.finale, 84.5); // ~235

  // Mechanical twin-blade aperture transition straddling bOpenJaw (bOpenJaw-5 .. bOpenJaw+10)
  const shutterClose = interpolate(frame, [bOpenJaw - 6, bOpenJaw], [0, 1], {
    ...CLAMP,
    easing: Easing.in(Easing.cubic),
  });
  const shutterOpen = interpolate(frame, [bOpenJaw + 2, bOpenJaw + 14], [1, 0], {
    ...CLAMP,
    easing: EASE.outExpo,
  });
  const shutterAmt = frame <= bOpenJaw ? shutterClose : shutterOpen;

  // ==================== PART A: 5-STUDIO GROUP PHOTO & REINLAB LOCKUP ====================
  const renderConvergence = () => {
    const blur = interpolate(frame, [0, 32], [2, 12], { ...CLAMP, easing: Easing.bezier(0.4, 0, 0.4, 1) });
    const recede = interpolate(frame, [bStamp - 4, bStamp + 14], [0, 1], CLAMP);

    // Crane camera drop then gentle forward breath (OutroGroupPhotoLaunch physics)
    const craneT = interpolate(frame, [0, 56], [0, 1], { ...CLAMP, easing: EASE.crane });
    const pushT = interpolate(frame, [56, bOpenJaw], [0, 1], CLAMP);
    const camScale = 1.07 - 0.07 * craneT + 0.03 * pushT;
    const camTilt = 4.5 * (1 - craneT);

    // Opening specular sweep
    const sweepX = interpolate(frame, [4, 26], [-700, 2100], { ...CLAMP, easing: Easing.bezier(0.4, 0, 0.6, 1) });
    const sweepOp = interpolate(frame, [4, 10, 20, 26], [0, 0.16, 0.16, 0], CLAMP);

    // Brand rule + wing extension lines
    const rule = interpolate(frame, [bStamp + 8, bStamp + 26], [0, 1], { ...CLAMP, easing: EASE.outExpo });
    const ruleExt = interpolate(frame, [bStamp + 10, bStamp + 24], [0, 1], { ...CLAMP, easing: EASE.outExpo });
    const ruleExtFade = interpolate(frame, [bStamp + 24, bStamp + 36], [1, 0], CLAMP);
    const subOp = interpolate(frame, [bStamp + 16, bStamp + 32], [0, 1], CLAMP);

    return (
      <AbsoluteFill style={{ background: TOKENS.alabaster, overflow: 'hidden' }}>
        <AbsoluteFill
          style={{
            transform: `perspective(1400px) rotateX(${camTilt}deg) scale(${camScale})`,
            transformOrigin: '50% 48%',
          }}
        >
          <PageCam
            src={SCREENS.archiveWall}
            pageH={1080}
            frame={0}
            keys={[{ frame: 0, cx: 960, cy: 540, zoom: 1.0, persp: 1600 }]}
            blur={blur}
          />
          <AbsoluteFill
            style={{
              background:
                'radial-gradient(1250px 760px at 50% 50%, rgba(244,243,238,0.92), rgba(244,243,238,0.74) 58%, rgba(244,243,238,0.52) 100%)',
            }}
          />

          {/* 5 Studio Hero Cards flying in from all 4 directions */}
          {GROUP_TILES.map((tile) => {
            if (frame < tile.cue) return null;
            const t = interpolate(frame, [tile.cue, tile.cue + 20], [0, 1], {
              ...CLAMP,
              easing: EASE.springFly,
            });
            const linT = interpolate(frame, [tile.cue, tile.cue + 20], [0, 1], CLAMP);
            const op = interpolate(frame, [tile.cue, tile.cue + 6], [0, 1], CLAMP);
            const x = tile.dx * (1 - t);
            const y = tile.dy * (1 - t);
            const rot = tile.rot * (2 - t);
            const s = 1.14 - 0.14 * t;
            const settledOp = op * (1 - 0.24 * recede);
            const showGhost = linT > 0.05 && linT < 0.92;

            return (
              <div key={tile.id}>
                {showGhost && (
                  <div
                    style={{
                      position: 'absolute',
                      left: tile.cx - tile.w / 2,
                      top: tile.cy - tile.h / 2,
                      width: tile.w,
                      height: tile.h,
                      transform: `translate(${x + tile.dx * 0.08}px, ${y + tile.dy * 0.08}px) rotate(${rot}deg) scale(${s})`,
                      opacity: 0.2 * (1 - linT),
                      filter: 'blur(8px)',
                      overflow: 'hidden',
                    }}
                  >
                    <Img src={staticFile(tile.src)} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                  </div>
                )}

                <div
                  style={{
                    position: 'absolute',
                    left: tile.cx - tile.w / 2,
                    top: tile.cy - tile.h / 2,
                    width: tile.w,
                    height: tile.h,
                    transform: `translate(${x}px, ${y}px) rotate(${rot}deg) scale(${s})`,
                    background: TOKENS.obsidian,
                    border: '2px solid rgba(17,18,20,0.22)',
                    borderTop: `5px solid ${TOKENS.orange}`,
                    boxShadow: '0 22px 54px rgba(10, 11, 13, 0.24)',
                    overflow: 'hidden',
                    opacity: settledOp,
                  }}
                >
                  <Img src={staticFile(tile.src)} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                  <div
                    style={{
                      position: 'absolute',
                      left: 12,
                      bottom: 12,
                      background: TOKENS.obsidian,
                      color: '#FFFFFF',
                      fontFamily: FONTS.mono,
                      fontSize: 28,
                      fontWeight: 800,
                      padding: '4px 14px',
                      borderLeft: `4px solid ${TOKENS.orange}`,
                    }}
                  >
                    {tile.tag}
                  </div>
                </div>
              </div>
            );
          })}
        </AbsoluteFill>

        {/* Deterministic Rhine Orange dust motes */}
        <AbsoluteFill style={{ pointerEvents: 'none' }}>
          {MOTES.map((d, i) => {
            const y = (((d.y0 - frame * d.rise) % 1080) + 1080) % 1080;
            const x = d.x + Math.sin(frame * d.swayFreq + d.phase) * d.swayAmp;
            return (
              <div
                key={i}
                style={{
                  position: 'absolute',
                  left: x,
                  top: y,
                  width: d.size,
                  height: d.size,
                  borderRadius: '50%',
                  background: i % 2 === 0 ? TOKENS.orange : TOKENS.ink,
                  opacity: d.opacity,
                }}
              />
            );
          })}
        </AbsoluteFill>

        {/* Specular opening sweep */}
        {sweepOp > 0 && (
          <AbsoluteFill style={{ pointerEvents: 'none', mixBlendMode: 'overlay' }}>
            <div
              style={{
                position: 'absolute',
                top: 0,
                bottom: 0,
                left: sweepX - 300,
                width: 600,
                background: 'linear-gradient(90deg, transparent, rgba(255,255,255,0.95) 50%, transparent)',
                opacity: sweepOp,
              }}
            />
          </AbsoluteFill>
        )}

        {/* Center Wordmark Lockup — stamps right on v78 (bStamp) and holds fully settled >1.25s! */}
        <AbsoluteFill style={{ justifyContent: 'center', alignItems: 'center', pointerEvents: 'none' }}>
          <div
            style={{
              textAlign: 'center',
              padding: '42px 88px',
              background: 'rgba(244, 243, 238, 0.92)',
              backdropFilter: 'blur(12px)',
              border: '1.5px solid rgba(17, 18, 20, 0.16)',
              borderTop: `6px solid ${TOKENS.orange}`,
              boxShadow: '0 28px 86px rgba(10, 11, 13, 0.18)',
              opacity: interpolate(frame, [bStamp - 2, bStamp + 8], [0, 1], CLAMP),
            }}
          >
            <div
              style={{
                fontFamily: FONTS.sans,
                fontSize: 162,
                fontWeight: 900,
                color: TOKENS.ink,
                letterSpacing: '0.06em',
                lineHeight: 1,
                display: 'flex',
                justifyContent: 'center',
              }}
            >
              {BRAND_LETTERS.map((ch, i) => {
                const d = bStamp + i * 2;
                const t = interpolate(frame, [d, d + 12], [0, 1], {
                  ...CLAMP,
                  easing: Easing.bezier(0.2, 0.75, 0.3, 1),
                });
                return (
                  <span
                    key={i}
                    style={{
                      display: 'inline-block',
                      opacity: t,
                      transform: `translateY(${(1 - t) * 32}px) scale(${1.28 - 0.28 * t})`,
                      filter: `blur(${(1 - t) * 7}px)`,
                    }}
                  >
                    {ch}
                  </span>
                );
              })}
            </div>

            {/* Precision Rhine Orange expanding bar + transient hairline wing extensions */}
            <div style={{ position: 'relative', height: 8, width: 360, margin: '26px auto 0' }}>
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  background: TOKENS.orange,
                  transform: `scaleX(${rule})`,
                }}
              />
              {ruleExt > 0 && ruleExtFade > 0 && (
                <>
                  <div
                    style={{
                      position: 'absolute',
                      top: 3,
                      height: 2,
                      right: '100%',
                      width: 240 * ruleExt,
                      background: TOKENS.orange,
                      opacity: ruleExtFade,
                    }}
                  />
                  <div
                    style={{
                      position: 'absolute',
                      top: 3,
                      height: 2,
                      left: '100%',
                      width: 240 * ruleExt,
                      background: TOKENS.orange,
                      opacity: ruleExtFade,
                    }}
                  />
                </>
              )}
            </div>

            <div
              style={{
                marginTop: 26,
                fontFamily: FONTS.mono,
                fontSize: 38,
                fontWeight: 800,
                letterSpacing: '0.16em',
                color: TOKENS.inkSoft,
                opacity: subOp,
              }}
            >
              ANALYSIS OS · 五大专业 AI 工作台
            </div>
          </div>
        </AbsoluteFill>
      </AbsoluteFill>
    );
  };

  // ==================== PART B: OPEN-JAW GLOWING MÖBIUS ∞ CLIFFHANGER ====================
  const renderOpenJaw = () => {
    const local = frame - bOpenJaw;
    const statusOp = interpolate(local, [8, 22], [0, 1], CLAMP);
    const subOp = interpolate(local, [34, 52], [0, 1], CLAMP);

    // Surgical 5-frame element-level signal glitch on Open-Jaw title block (v84.5)
    const inGlitch = frame >= bGlitch && frame < bGlitch + 6;
    const glitchDx = inGlitch ? (frame % 2 === 0 ? 10 : -8) : 0;

    return (
      <AbsoluteFill style={{ background: TOKENS.obsidian, overflow: 'hidden' }}>
        {/* 60fps deterministic 3D glowing orange Möbius wireframe ∞ */}
        <MobiusWireframe frame={local} centerY={435} scaleMul={0.84} />

        {/* Top Online Labs Telemetry Bar */}
        <div
          style={{
            position: 'absolute',
            top: 42,
            left: 56,
            right: 56,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            opacity: statusOp,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
            {ONLINE_CODES.map((code) => (
              <div
                key={code}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  padding: '8px 18px',
                  background: 'rgba(255,255,255,0.06)',
                  border: '1px solid rgba(255,255,255,0.14)',
                  fontFamily: FONTS.mono,
                  fontSize: 30,
                  fontWeight: 700,
                  color: 'rgba(255,255,255,0.88)',
                }}
              >
                <span
                  style={{
                    width: 11,
                    height: 11,
                    borderRadius: '50%',
                    background: TOKENS.emeraldBright,
                  }}
                />
                {code}
              </div>
            ))}
          </div>
          <div
            style={{
              fontFamily: FONTS.mono,
              fontSize: 32,
              fontWeight: 800,
              color: TOKENS.orangeBright,
              letterSpacing: '0.14em',
            }}
          >
            REINLAB // ARCH ∞
          </div>
        </div>

        {/* Center-Bottom Open-Jaw Reveal: Split-Flap 06 AUTO · 07 DATA — STANDING BY */}
        <div
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            bottom: 84,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 24,
            transform: `translateX(${glitchDx}px)`,
          }}
        >
          <SplitFlapRow
            text="06 AUTO  07 DATA"
            startFrame={12}
            accentIndices={[0, 1, 9, 10]}
            cellW={76}
            cellH={104}
            frame={local}
          />

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 24,
              opacity: subOp,
              padding: '12px 34px',
              background: 'rgba(10, 11, 13, 0.85)',
              border: '1.5px solid rgba(255, 106, 0, 0.45)',
            }}
          >
            <span
              style={{
                width: 14,
                height: 14,
                borderRadius: '50%',
                background: TOKENS.orange,
                opacity: 0.45 + 0.55 * Math.sin(local * 0.25),
              }}
            />
            <span
              style={{
                fontFamily: FONTS.mono,
                fontSize: 36,
                fontWeight: 800,
                color: '#FFFFFF',
                letterSpacing: '0.14em',
              }}
            >
              STANDING BY
            </span>
            <span style={{ color: TOKENS.orange, fontSize: 34, fontWeight: 800 }}>//</span>
            <span
              style={{
                fontFamily: FONTS.sans,
                fontSize: 38,
                fontWeight: 800,
                color: TOKENS.orangeBright,
              }}
            >
              即将接入 · 敬请期待
            </span>
          </div>
        </div>
      </AbsoluteFill>
    );
  };

  return (
    <AbsoluteFill style={{ background: TOKENS.obsidian, overflow: 'hidden' }}>
      {frame < bOpenJaw ? renderConvergence() : renderOpenJaw()}

      {/* Twin Mechanical Obsidian Aperture Blades (clean razor shutter at v82!) */}
      {shutterAmt > 0.005 && (
        <>
          <div
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              right: 0,
              height: 540 * shutterAmt,
              background: TOKENS.obsidian,
              borderBottom: `4px solid ${TOKENS.orange}`,
              zIndex: 80,
            }}
          />
          <div
            style={{
              position: 'absolute',
              bottom: 0,
              left: 0,
              right: 0,
              height: 540 * shutterAmt,
              background: TOKENS.obsidian,
              borderTop: `4px solid ${TOKENS.orange}`,
              zIndex: 80,
            }}
          />
        </>
      )}
    </AbsoluteFill>
  );
};
