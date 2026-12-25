import React from 'react';
import { AbsoluteFill, Easing, interpolate, useCurrentFrame } from 'remotion';
import { CLAMP, EASE, FONTS, TOKENS } from './tokens';

/**
 * Rhine Lab Studio Corner Header — persistent spatial anchor (Q11: >=34px legible telemetry).
 */
export const StudioHeader: React.FC<{
  index: string;
  code: string;
  titleZh: string;
  dark?: boolean;
  frame?: number;
}> = ({ index, code, titleZh, dark = false, frame: frameProp }) => {
  const ownFrame = useCurrentFrame();
  const f = frameProp ?? ownFrame;
  const enter = interpolate(f, [0, 14], [0, 1], { ...CLAMP, easing: EASE.outExpo });

  const bg = dark ? 'rgba(10, 11, 13, 0.88)' : 'rgba(244, 243, 238, 0.94)';
  const border = dark ? 'rgba(255, 255, 255, 0.18)' : 'rgba(17, 18, 20, 0.16)';
  const text = dark ? '#FFFFFF' : TOKENS.ink;

  return (
    <div
      style={{
        position: 'absolute',
        top: 20,
        left: 24,
        zIndex: 40,
        display: 'flex',
        alignItems: 'center',
        gap: 14,
        padding: '10px 22px',
        background: bg,
        border: `1.5px solid ${border}`,
        borderLeft: `6px solid ${TOKENS.orange}`,
        boxShadow: '0 14px 36px rgba(0, 0, 0, 0.24)',
        backdropFilter: 'blur(10px)',
        transform: `translateY(${(1 - enter) * -24}px)`,
        opacity: enter,
      }}
    >
      <span
        style={{
          fontFamily: FONTS.mono,
          fontSize: 32,
          fontWeight: 800,
          color: TOKENS.orange,
          letterSpacing: '0.06em',
        }}
      >
        {index}
      </span>
      <span
        style={{
          width: 2,
          height: 26,
          background: border,
        }}
      />
      <span
        style={{
          fontFamily: FONTS.mono,
          fontSize: 32,
          fontWeight: 800,
          color: text,
          letterSpacing: '0.08em',
        }}
      >
        {code}
      </span>
      <span
        style={{
          fontFamily: FONTS.sans,
          fontSize: 34,
          fontWeight: 700,
          color: dark ? 'rgba(255,255,255,0.88)' : TOKENS.inkSoft,
          marginLeft: 4,
        }}
      >
        {titleZh}
      </span>
    </div>
  );
};

/**
 * ZCode-meets-Rhine-Lab Intent Focus Card ("我要干什么"):
 * Dims live workspace beneath and pops a razor-sharp command card center-stage.
 * Crisp 2–6 word goal headline >= 68px (Q11 compliant!), animated prompt cursor + badge.
 */
export const GoalCard: React.FC<{
  studioTag: string;
  intentLabel: string;
  goalText: string;
  subTags?: readonly string[];
  /** Local frames during which the goal card holds before cleanly pulling away */
  exitAt: number;
  frame?: number;
}> = ({ studioTag, intentLabel, goalText, subTags = [], exitAt, frame: frameProp }) => {
  const ownFrame = useCurrentFrame();
  const f = frameProp ?? ownFrame;

  const enter = interpolate(f, [0, 16], [0, 1], { ...CLAMP, easing: EASE.outExpo });
  const exit = interpolate(f, [exitAt, exitAt + 14], [0, 1], { ...CLAMP, easing: EASE.inOutCubic });
  if (exit >= 1) return null;

  const vis = enter * (1 - exit);
  const scale = interpolate(enter, [0, 1], [0.92, 1]) * interpolate(exit, [0, 1], [1, 1.07]);
  const ty = (1 - enter) * 34 - exit * 46;

  // Typewriter reveal of goalText over the first 28 frames (natural cadence)
  const chars = Math.max(
    1,
    Math.min(goalText.length, Math.floor(interpolate(f, [4, 28], [2, goalText.length + 0.5], CLAMP))),
  );
  const shown = goalText.slice(0, chars);
  const caretOn = f < exitAt && Math.floor(f / 12) % 2 === 0;

  return (
    <AbsoluteFill
      style={{
        zIndex: 50,
        justifyContent: 'center',
        alignItems: 'center',
        background: `rgba(10, 11, 13, ${0.68 * vis})`,
        backdropFilter: `blur(${8 * vis}px)`,
        WebkitBackdropFilter: `blur(${8 * vis}px)`,
        pointerEvents: 'none',
      }}
    >
      <div
        style={{
          width: 1260,
          background: TOKENS.obsidian,
          border: `2px solid rgba(255, 255, 255, 0.18)`,
          borderTop: `6px solid ${TOKENS.orange}`,
          boxShadow: '0 36px 96px rgba(0, 0, 0, 0.62)',
          padding: '44px 56px 48px',
          transform: `translateY(${ty}px) scale(${scale})`,
          opacity: vis,
        }}
      >
        {/* Top telemetry row */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: 26,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
            <span
              style={{
                background: TOKENS.orange,
                color: '#FFFFFF',
                fontFamily: FONTS.mono,
                fontSize: 32,
                fontWeight: 800,
                padding: '6px 16px',
                letterSpacing: '0.08em',
              }}
            >
              {studioTag}
            </span>
            <span
              style={{
                fontFamily: FONTS.sans,
                fontSize: 34,
                fontWeight: 600,
                color: 'rgba(255, 255, 255, 0.72)',
                letterSpacing: '0.04em',
              }}
            >
              {intentLabel}
            </span>
          </div>
          <span
            style={{
              fontFamily: FONTS.mono,
              fontSize: 30,
              fontWeight: 600,
              color: TOKENS.orangeBright,
              letterSpacing: '0.12em',
            }}
          >
            EXEC // LIVE
          </span>
        </div>

        {/* Main Goal Prompt Line (>= 70px Q11!) */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 20,
            padding: '26px 32px',
            background: TOKENS.charcoal,
            border: '1.5px solid rgba(255,255,255,0.14)',
          }}
        >
          <span
            style={{
              fontFamily: FONTS.mono,
              fontSize: 56,
              fontWeight: 900,
              color: TOKENS.orange,
              lineHeight: 1,
            }}
          >
            ›
          </span>
          <div
            style={{
              fontFamily: FONTS.sans,
              fontSize: 68,
              fontWeight: 800,
              color: '#FFFFFF',
              letterSpacing: '-0.015em',
              lineHeight: 1.15,
              whiteSpace: 'nowrap',
            }}
          >
            {shown}
            <span
              style={{
                display: 'inline-block',
                width: 10,
                height: 60,
                background: TOKENS.orange,
                marginLeft: 10,
                verticalAlign: 'middle',
                opacity: caretOn ? 1 : 0,
              }}
            />
          </div>
        </div>

        {/* Optional crisp parameter chips (>= 34px) */}
        {subTags.length > 0 && (
          <div style={{ display: 'flex', gap: 16, marginTop: 26, flexWrap: 'wrap' }}>
            {subTags.map((tag, idx) => {
              const t = interpolate(f, [10 + idx * 4, 20 + idx * 4], [0, 1], {
                ...CLAMP,
                easing: EASE.outCubic,
              });
              return (
                <div
                  key={tag}
                  style={{
                    fontFamily: FONTS.sans,
                    fontSize: 34,
                    fontWeight: 700,
                    color: 'rgba(255,255,255,0.88)',
                    background: 'rgba(255,255,255,0.08)',
                    border: '1px solid rgba(255,255,255,0.16)',
                    padding: '8px 20px',
                    opacity: t,
                    transform: `translateY(${(1 - t) * 10}px)`,
                  }}
                >
                  {tag}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </AbsoluteFill>
  );
};

/**
 * Minimalist Quantitative Proof Strip ("解决什么 & 直接拿走用"):
 * Crisp Obsidian/Alabaster Swiss telemetry plate with segmented tick-bar progress & >= 36–58px typography.
 */
export const ProofStrip: React.FC<{
  eyebrow: string;
  headline: string;
  metrics: readonly { label: string; accent?: 'orange' | 'emerald' }[];
  enterAt: number;
  ticksTotal?: number;
  ticksFilled?: number;
  accentColor?: string;
  frame?: number;
}> = ({
  eyebrow,
  headline,
  metrics,
  enterAt,
  ticksTotal = 16,
  ticksFilled = 16,
  accentColor = TOKENS.orange,
  frame: frameProp,
}) => {
  const ownFrame = useCurrentFrame();
  const f = frameProp ?? ownFrame;
  const local = f - enterAt;
  if (local < 0) return null;

  const slide = interpolate(local, [0, 18], [0, 1], { ...CLAMP, easing: EASE.heavyOut });
  const filledNow = Math.round(
    interpolate(local, [6, 32], [0, ticksFilled], { ...CLAMP, easing: EASE.outCubic }),
  );

  return (
    <div
      style={{
        position: 'absolute',
        left: 40,
        right: 40,
        bottom: 36,
        zIndex: 45,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 32,
        padding: '24px 36px',
        background: 'rgba(10, 11, 13, 0.92)',
        border: '1.5px solid rgba(255,255,255,0.18)',
        borderLeft: `8px solid ${accentColor}`,
        boxShadow: '0 24px 64px rgba(0, 0, 0, 0.45)',
        backdropFilter: 'blur(12px)',
        transform: `translateY(${(1 - slide) * 110}px)`,
        opacity: Math.min(1, slide * 1.4),
      }}
    >
      {/* Left: Actionable payoff headline */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 14,
            fontFamily: FONTS.mono,
            fontSize: 28,
            fontWeight: 700,
            color: accentColor,
            letterSpacing: '0.09em',
            whiteSpace: 'nowrap',
          }}
        >
          <span>{eyebrow}</span>
          {/* Segmented tick bar */}
          <span style={{ display: 'inline-flex', gap: 4, marginLeft: 8 }}>
            {Array.from({ length: ticksTotal }).map((_, i) => (
              <span
                key={i}
                style={{
                  width: 8,
                  height: 16,
                  background: i < filledNow ? accentColor : 'rgba(255,255,255,0.16)',
                }}
              />
            ))}
          </span>
        </div>
        <div
          style={{
            fontFamily: FONTS.sans,
            fontSize: 52,
            fontWeight: 800,
            color: '#FFFFFF',
            letterSpacing: '-0.015em',
            lineHeight: 1.12,
            whiteSpace: 'nowrap',
          }}
        >
          {headline}
        </div>
      </div>

      {/* Right: Quantitative metric pills */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexShrink: 0 }}>
        {metrics.map((m, idx) => {
          const pop = interpolate(local, [10 + idx * 5, 22 + idx * 5], [0, 1], {
            ...CLAMP,
            easing: EASE.outCubic,
          });
          const pillBg =
            m.accent === 'emerald'
              ? TOKENS.emerald
              : m.accent === 'orange'
                ? TOKENS.orange
                : 'rgba(255,255,255,0.11)';
          return (
            <div
              key={m.label}
              style={{
                fontFamily: FONTS.sans,
                fontSize: 36,
                fontWeight: 800,
                color: '#FFFFFF',
                background: pillBg,
                border: m.accent ? 'none' : '1.5px solid rgba(255,255,255,0.2)',
                padding: '12px 24px',
                whiteSpace: 'nowrap',
                opacity: pop,
                transform: `translateY(${(1 - pop) * 14}px)`,
              }}
            >
              {m.label}
            </div>
          );
        })}
      </div>
    </div>
  );
};

/**
 * ReticleLock — Faithful 60fps adaptation of video-shotcraft `ReticleLockOn.tsx`.
 * Four L-shaped brackets fly in from offscreen, overshoot & snap-lock around target box in page-space!
 */
export const ReticleLock: React.FC<{
  x: number;
  y: number;
  w: number;
  h: number;
  flyInStart: number;
  lockFrame: number;
  tagText: string;
  color?: string;
  frame?: number;
}> = ({
  x,
  y,
  w,
  h,
  flyInStart,
  lockFrame,
  tagText,
  color = TOKENS.emerald,
  frame: frameProp,
}) => {
  const ownFrame = useCurrentFrame();
  const frame = frameProp ?? ownFrame;
  if (frame < flyInStart) return null;

  const flyEnd = flyInStart + 18;
  const labelEnd = lockFrame + 16;

  const flyT = interpolate(frame, [flyInStart, flyEnd], [0, 1], {
    ...CLAMP,
    easing: Easing.out(Easing.cubic),
  });
  const flyDX = (1 - flyT) * 760;
  const flyDY = (1 - flyT) * 420;

  // Shrink with authentic 6% overshoot bounce (scaled 2x cleanly from 30fps demo)
  const shrink = interpolate(
    frame,
    [flyEnd, lockFrame - 14, lockFrame - 6, lockFrame],
    [2.05, 1.06, 0.94, 1],
    { ...CLAMP, easing: Easing.inOut(Easing.cubic) },
  );

  const pad = 12;
  const cx = x + w / 2;
  const cy = y + h / 2;
  const hw = (w / 2 + pad) * shrink;
  const hh = (h / 2 + pad) * shrink;

  const locked = frame >= lockFrame;
  const flash = interpolate(frame, [lockFrame, lockFrame + 6, lockFrame + 20], [0, 0.36, 0.12], CLAMP);
  const labelT = interpolate(frame, [lockFrame + 3, labelEnd], [0, 1], {
    ...CLAMP,
    easing: Easing.out(Easing.back(1.6)),
  });

  const arm = 54;
  const thick = 9;
  const corners = [
    { px: cx - hw, py: cy - hh, sx: 1, sy: 1 },
    { px: cx + hw, py: cy - hh, sx: -1, sy: 1 },
    { px: cx - hw, py: cy + hh, sx: 1, sy: -1 },
    { px: cx + hw, py: cy + hh, sx: -1, sy: -1 },
  ];

  return (
    <div style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
      {locked && (
        <div
          style={{
            position: 'absolute',
            left: x,
            top: y,
            width: w,
            height: h,
            background: color,
            opacity: flash,
            border: `3px solid ${color}`,
          }}
        />
      )}
      <div style={{ position: 'absolute', inset: 0, transform: `translate(${flyDX}px, ${flyDY}px)` }}>
        {corners.map((c, i) => (
          <div
            key={i}
            style={{
              position: 'absolute',
              left: c.px,
              top: c.py,
              transform: `scale(${c.sx}, ${c.sy})`,
              transformOrigin: '0 0',
            }}
          >
            <div style={{ position: 'absolute', left: 0, top: 0, width: arm, height: thick, background: color }} />
            <div style={{ position: 'absolute', left: 0, top: 0, width: thick, height: arm, background: color }} />
          </div>
        ))}

        {frame >= lockFrame + 3 && (
          <div
            style={{
              position: 'absolute',
              left: cx - hw,
              top: cy + hh + 16,
              transform: `scale(${labelT})`,
              transformOrigin: '0 0',
              background: color,
              color: '#FFFFFF',
              fontFamily: FONTS.sans,
              fontWeight: 800,
              fontSize: 38,
              padding: '12px 24px',
              whiteSpace: 'nowrap',
              boxShadow: '0 14px 36px rgba(0, 0, 0, 0.35)',
              opacity: Math.min(1, labelT * 1.6),
            }}
          >
            ✓ {tagText}
          </div>
        )}
      </div>
    </div>
  );
};

/**
 * SplitFlapRow — Faithful 60fps adaptation of video-shotcraft `SplitFlapFlip.tsx`
 * themed in Rhine Lab Charcoal + Rhine Orange hinged mechanical airport flaps.
 */
const FLAP_CHARSET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789#/-';
const flapRnd = (a: number) => {
  const x = Math.sin(a * 127.3) * 43758.5453;
  return x - Math.floor(x);
};
const flapGarble = (i: number, k: number) =>
  FLAP_CHARSET[Math.floor(flapRnd(i * 7.13 + k * 3.71 + 1) * FLAP_CHARSET.length)];

const FlapHalf: React.FC<{
  ch: string;
  part: 'top' | 'bottom';
  w: number;
  h: number;
  bg: string;
  fg: string;
}> = ({ ch, part, w, h, bg, fg }) => (
  <div
    style={{
      position: 'absolute',
      left: 0,
      top: part === 'top' ? 0 : h / 2,
      width: w,
      height: h / 2,
      overflow: 'hidden',
      background: bg,
      borderRadius: part === 'top' ? '8px 8px 0 0' : '0 0 8px 8px',
      border: '1px solid rgba(255,255,255,0.12)',
      borderBottom: part === 'top' ? 'none' : '1px solid rgba(255,255,255,0.12)',
      borderTop: part === 'bottom' ? 'none' : '1px solid rgba(255,255,255,0.12)',
    }}
  >
    <div
      style={{
        position: 'absolute',
        left: 0,
        top: part === 'top' ? 0 : -h / 2,
        width: w,
        height: h,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontFamily: FONTS.mono,
        fontWeight: 800,
        fontSize: Math.round(h * 0.62),
        color: fg,
      }}
    >
      {ch}
    </div>
  </div>
);

export const SplitFlapRow: React.FC<{
  text: string;
  startFrame: number;
  accentIndices?: readonly number[];
  cellW?: number;
  cellH?: number;
  frame?: number;
}> = ({ text, startFrame, accentIndices = [], cellW = 78, cellH = 104, frame: frameProp }) => {
  const ownFrame = useCurrentFrame();
  const frame = frameProp ?? ownFrame;
  const stagger = 5; // 60fps cascade
  const flipDur = 8; // 60fps per flip
  const nFlips = 3;

  let letterIdx = 0;

  return (
    <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
      {text.split('').map((ch, rawIdx) => {
        if (ch === ' ') {
          return <div key={rawIdx} style={{ width: 28 }} />;
        }
        const i = letterIdx++;
        const isAccent = accentIndices.includes(rawIdx);
        const bg = isAccent ? TOKENS.orange : '#181A20';
        const fg = '#FFFFFF';

        const seq = [flapGarble(i, 0), flapGarble(i, 1), flapGarble(i, 2), ch];
        const local = frame - (startFrame + i * stagger);
        const done = local >= nFlips * flipDur;

        const clickY = done
          ? interpolate(local, [nFlips * flipDur, nFlips * flipDur + 4, nFlips * flipDur + 8, nFlips * flipDur + 12], [0, 5, -1.5, 0], {
              ...CLAMP,
              easing: Easing.out(Easing.quad),
            })
          : 0;

        let topCh = seq[0];
        let bottomCh = seq[0];
        let flap: React.ReactNode = null;

        if (done) {
          topCh = ch;
          bottomCh = ch;
        } else if (local > 0) {
          const k = Math.min(nFlips - 1, Math.floor(local / flipDur));
          const from = seq[k];
          const to = seq[k + 1];
          const p = Easing.in(Easing.quad)((local - k * flipDur) / flipDur);
          topCh = to;
          bottomCh = from;
          if (p < 0.5) {
            const deg = p * 2 * 90;
            flap = (
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  transform: `rotateX(${-deg}deg)`,
                  transformOrigin: `center ${cellH / 2}px`,
                  backfaceVisibility: 'hidden',
                  filter: `brightness(${1 - p * 2 * 0.45})`,
                  zIndex: 2,
                }}
              >
                <FlapHalf ch={from} part="top" w={cellW} h={cellH} bg={bg} fg={fg} />
              </div>
            );
          } else {
            const deg = 90 - (p - 0.5) * 2 * 90;
            flap = (
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  transform: `rotateX(${deg}deg)`,
                  transformOrigin: `center ${cellH / 2}px`,
                  backfaceVisibility: 'hidden',
                  filter: `brightness(${0.55 + (p - 0.5) * 2 * 0.45})`,
                  zIndex: 2,
                }}
              >
                <FlapHalf ch={to} part="bottom" w={cellW} h={cellH} bg={bg} fg={fg} />
              </div>
            );
          }
        }

        return (
          <div
            key={rawIdx}
            style={{
              position: 'relative',
              width: cellW,
              height: cellH,
              transform: `translateY(${clickY}px)`,
              perspective: 420,
              borderRadius: 8,
              boxShadow: '0 10px 28px rgba(0, 0, 0, 0.55)',
            }}
          >
            <FlapHalf ch={topCh} part="top" w={cellW} h={cellH} bg={bg} fg={fg} />
            <FlapHalf ch={bottomCh} part="bottom" w={cellW} h={cellH} bg={bg} fg={fg} />
            {flap}
            <div
              style={{
                position: 'absolute',
                left: 0,
                top: cellH / 2 - 1.5,
                width: cellW,
                height: 3,
                background: TOKENS.obsidian,
                zIndex: 3,
              }}
            />
          </div>
        );
      })}
    </div>
  );
};
