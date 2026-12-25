import React from 'react';
import { AbsoluteFill, Easing, interpolate, useCurrentFrame } from 'remotion';
import { FONTS, LAB_META, RHINE, VIDEO_FPS, type PromoLang } from '../theme';

/**
 * Restrained Swiss-grid registration frame (4 precision 1px corner ticks + top-right telemetry).
 * Automatically hidden during full-frame breathing passages (e.g., Hero90 coastal flight 60..64.286s)
 * and during Open-Jaw cut-to-obsidian silence.
 */
export const RhineFrameChrome: React.FC<{
  dark?: boolean;
  eyebrow?: string;
  labCode?: string;
  labNum?: string;
  lang: PromoLang;
  tierLabel: string;
  opacity?: number;
}> = ({ dark = false, eyebrow, labCode, labNum, lang, tierLabel, opacity = 1 }) => {
  if (opacity <= 0.01) return null;
  const stroke = dark ? 'rgba(255,255,255,0.22)' : 'rgba(20,18,19,0.22)';
  const fg = dark ? 'rgba(244,243,239,0.82)' : 'rgba(20,18,19,0.78)';
  const bg = dark ? 'rgba(8,8,8,0.82)' : 'rgba(244,243,239,0.90)';
  const border = dark ? 'rgba(255,255,255,0.14)' : 'rgba(20,18,19,0.16)';

  return (
    <AbsoluteFill style={{ pointerEvents: 'none', opacity }}>
      {/* Four 1px architectural crop marks */}
      {[
        { top: 20, left: 24, borderTop: `1.5px solid ${stroke}`, borderLeft: `1.5px solid ${stroke}` },
        { top: 20, right: 24, borderTop: `1.5px solid ${stroke}`, borderRight: `1.5px solid ${stroke}` },
        { bottom: 20, left: 24, borderBottom: `1.5px solid ${stroke}`, borderLeft: `1.5px solid ${stroke}` },
        { bottom: 20, right: 24, borderBottom: `1.5px solid ${stroke}`, borderRight: `1.5px solid ${stroke}` },
      ].map((s, idx) => (
        <div key={idx} style={{ position: 'absolute', width: 13, height: 13, ...s }} />
      ))}

      {/* Top-right restrained ReinLab stamp (leaves app's own top-left header bar 100% unobstructed) */}
      <div
        style={{
          position: 'absolute',
          top: 14,
          right: 28,
          display: 'inline-flex',
          alignItems: 'center',
          gap: 10,
          padding: '6px 13px',
          background: bg,
          border: `1px solid ${border}`,
          borderLeft: `3px solid ${RHINE.accent}`,
          fontFamily: FONTS.mono,
          fontSize: 12,
          fontWeight: 600,
          letterSpacing: '0.15em',
          textTransform: 'uppercase',
          color: fg,
        }}
      >
        <strong style={{ color: dark ? '#FBFBF9' : RHINE.ink }}>REINLAB</strong>
        <span style={{ opacity: 0.4 }}>|</span>
        <span>{tierLabel}</span>
        <span style={{ opacity: 0.4 }}>|</span>
        <span style={{ color: RHINE.accent }}>{lang.toUpperCase()}</span>
      </div>
    </AbsoluteFill>
  );
};

/**
 * Editorial Title Plate over Live Footage (Swiss 12-column grid, 1px hairlines, #FF6A00 accent).
 * Supports both Hero90 measured callouts and Sizzle40 2-4 word kinetic hits (Q11: >=44-68px bold type).
 */
export const EditorialTitleOverlay: React.FC<{
  title: string;
  purposeLine?: string;
  kineticHit?: string;
  eyebrow?: string;
  dark?: boolean;
  durationInFrames: number;
  holdUntilLocalFrame?: number;
  isSizzle?: boolean;
  showFiveLabRail?: boolean;
  lang: PromoLang;
  position?: 'top-left' | 'center-hero';
}> = ({
  title,
  purposeLine,
  kineticHit,
  eyebrow,
  dark = false,
  durationInFrames,
  holdUntilLocalFrame,
  isSizzle = false,
  showFiveLabRail = false,
  lang,
  position = 'top-left',
}) => {
  const frame = useCurrentFrame();
  const visibleEnd = holdUntilLocalFrame ?? durationInFrames;
  if (frame > visibleEnd + 10) return null;

  const enterT = interpolate(frame, [0, 12], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
    easing: Easing.bezier(0.16, 1, 0.3, 1),
  });
  const exitT = interpolate(frame, [Math.max(14, visibleEnd - 10), visibleEnd], [1, 0], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
    easing: Easing.bezier(0.7, 0, 0.84, 0),
  });
  const alpha = enterT * exitT;

  if (position === 'center-hero') {
    // Opening Wordmark + Category Thesis Plate (Hero90 Scene 1 / Sizzle40 Scene 1)
    return (
      <AbsoluteFill
        style={{
          justifyContent: 'center',
          alignItems: 'flex-start',
          padding: '0 110px',
          pointerEvents: 'none',
          opacity: alpha,
        }}
      >
        <div
          style={{
            maxWidth: 1320,
            padding: '38px 48px 42px 44px',
            background: 'rgba(8, 8, 8, 0.82)',
            border: '1px solid rgba(255, 255, 255, 0.16)',
            borderLeft: `5px solid ${RHINE.accent}`,
            boxShadow: '0 24px 68px rgba(0, 0, 0, 0.56)',
            transform: `translate3d(0, ${(1 - enterT) * 18}px, 0)`,
          }}
        >
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 12,
              fontFamily: FONTS.mono,
              fontSize: 18,
              fontWeight: 600,
              letterSpacing: '0.18em',
              color: '#FFB066',
              marginBottom: 14,
            }}
          >
            <span style={{ width: 9, height: 9, background: RHINE.accent }} />
            <span>{eyebrow || 'REINLAB LLC · ANALYSIS OS'}</span>
          </div>
          <div
            style={{
              fontFamily: FONTS.display,
              fontSize: isSizzle ? 76 : 68,
              fontWeight: 800,
              lineHeight: 1.08,
              letterSpacing: lang === 'en' ? '-0.02em' : '0.01em',
              color: '#FBFBF9',
            }}
          >
            {title}
          </div>
          {kineticHit && (
            <div
              style={{
                marginTop: 16,
                display: 'inline-block',
                padding: '6px 16px',
                background: RHINE.accent,
                color: '#080808',
                fontFamily: FONTS.display,
                fontSize: 30,
                fontWeight: 800,
                letterSpacing: '0.06em',
              }}
            >
              {kineticHit}
            </div>
          )}
          {purposeLine && (
            <div
              style={{
                marginTop: 18,
                fontFamily: FONTS.ui,
                fontSize: 30,
                fontWeight: 500,
                lineHeight: 1.38,
                color: 'rgba(244, 243, 239, 0.88)',
              }}
            >
              {purposeLine}
            </div>
          )}
        </div>
      </AbsoluteFill>
    );
  }

  // Standard architectural editorial margin plate positioned cleanly below the 48px app header bar
  const surfaceBg = dark ? 'rgba(8, 8, 8, 0.90)' : 'rgba(18, 17, 18, 0.92)';
  const slideX = (1 - enterT) * -22;

  return (
    <div
      style={{
        position: 'absolute',
        left: 34,
        top: 62,
        maxWidth: isSizzle ? 700 : 760,
        padding: isSizzle ? '13px 22px 15px 18px' : '14px 24px 16px 20px',
        background: surfaceBg,
        border: '1px solid rgba(255, 255, 255, 0.15)',
        borderLeft: `4px solid ${RHINE.accent}`,
        color: '#FBFBF9',
        opacity: alpha,
        transform: `translate3d(${slideX}px, 0, 0)`,
        boxShadow: '0 14px 36px rgba(0, 0, 0, 0.34)',
        pointerEvents: 'none',
      }}
    >
      {eyebrow && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            fontFamily: FONTS.mono,
            fontSize: 12.5,
            fontWeight: 600,
            letterSpacing: '0.15em',
            textTransform: 'uppercase',
            color: '#FFB066',
            marginBottom: 6,
          }}
        >
          <span style={{ width: 6, height: 6, background: RHINE.accent }} />
          <span>{eyebrow}</span>
        </div>
      )}
      {isSizzle && kineticHit ? (
        <>
          <div
            style={{
              fontFamily: FONTS.display,
              fontSize: 52,
              fontWeight: 800,
              lineHeight: 1.08,
              letterSpacing: lang === 'en' ? '-0.01em' : '0.02em',
              color: '#FBFBF9',
            }}
          >
            {kineticHit}
          </div>
          <div
            style={{
              marginTop: 6,
              fontFamily: FONTS.ui,
              fontSize: 22,
              fontWeight: 500,
              color: 'rgba(255, 196, 148, 0.92)',
              letterSpacing: '0.02em',
            }}
          >
            {title}
          </div>
        </>
      ) : (
        <>
          <div
            style={{
              fontFamily: FONTS.display,
              fontSize: 40,
              fontWeight: 800,
              lineHeight: 1.12,
              letterSpacing: lang === 'en' ? '-0.01em' : '0.01em',
              color: '#FBFBF9',
            }}
          >
            {title}
          </div>
          {purposeLine && (
            <div
              style={{
                marginTop: 6,
                fontFamily: FONTS.ui,
                fontSize: 22,
                fontWeight: 500,
                lineHeight: 1.38,
                color: 'rgba(244, 243, 239, 0.84)',
              }}
            >
              {purposeLine}
            </div>
          )}
        </>
      )}

      {showFiveLabRail && (
        <div
          style={{
            marginTop: 14,
            paddingTop: 12,
            borderTop: '1px solid rgba(255, 255, 255, 0.14)',
            display: 'flex',
            flexWrap: 'wrap',
            gap: 8,
          }}
        >
          {LAB_META.map((lab) => (
            <span
              key={lab.code}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '4px 10px',
                background: 'rgba(255, 255, 255, 0.08)',
                border: '1px solid rgba(255, 255, 255, 0.14)',
                fontFamily: FONTS.mono,
                fontSize: 13,
                color: '#FBFBF9',
              }}
            >
              <strong style={{ color: RHINE.accent }}>{lab.code}</strong>
              <span style={{ fontFamily: FONTS.ui, opacity: 0.85 }}>{lab[lang]}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
};

/**
 * Broadcast-grade bottom-center Rhine Lab subtitle bar (Q11: >=32-34px crisp legible text).
 * Max 2 lines, consistent lower safe margin.
 */
export const RhineSubtitleBar: React.FC<{
  primary: string;
  voice?: 'narrator' | 'security';
  lang: PromoLang;
  durationInFrames: number;
}> = ({ primary, voice = 'narrator', lang, durationInFrames }) => {
  const frame = useCurrentFrame();
  const inT = interpolate(frame, [0, 7], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
    easing: Easing.bezier(0.16, 1, 0.3, 1),
  });
  const outT = interpolate(frame, [Math.max(8, durationInFrames - 7), durationInFrames], [1, 0], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const isSecurity = voice === 'security';

  return (
    <div
      style={{
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 34,
        display: 'flex',
        justifyContent: 'center',
        padding: '0 96px',
        pointerEvents: 'none',
        opacity: inT * outT,
        transform: `translate3d(0, ${(1 - inT) * 8}px, 0)`,
      }}
    >
      <div
        style={{
          maxWidth: 1460,
          padding: '14px 28px 15px 26px',
          background: isSecurity ? 'rgba(8, 8, 8, 0.94)' : 'rgba(14, 13, 14, 0.89)',
          border: isSecurity
            ? '1px solid rgba(255, 106, 0, 0.56)'
            : '1px solid rgba(255, 255, 255, 0.14)',
          borderLeft: `4px solid ${RHINE.accent}`,
          boxShadow: '0 14px 36px rgba(0, 0, 0, 0.38)',
          textAlign: 'center',
        }}
      >
        <div
          style={{
            fontFamily: FONTS.ui,
            fontSize: lang === 'en' ? 32 : 34,
            fontWeight: 600,
            lineHeight: 1.38,
            letterSpacing: lang === 'en' ? '0.01em' : '0.025em',
            color: isSecurity ? '#FFE0C2' : '#FBFBF9',
          }}
        >
          {primary}
        </div>
      </div>
    </div>
  );
};

/**
 * Architectural 1px signal-orange hairline wipe on selected section transitions.
 */
export const RhineSignalWipe: React.FC<{ durationInFrames?: number }> = ({
  durationInFrames = 14,
}) => {
  const frame = useCurrentFrame();
  if (frame >= durationInFrames) return null;
  const p = interpolate(frame, [0, durationInFrames], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
    easing: Easing.bezier(0.22, 1, 0.36, 1),
  });
  const x = interpolate(p, [0, 1], [-40, 1960]);
  const alpha = interpolate(p, [0, 0.25, 1], [0.95, 0.8, 0]);

  return (
    <AbsoluteFill style={{ pointerEvents: 'none', overflow: 'hidden' }}>
      <div
        style={{
          position: 'absolute',
          top: 0,
          bottom: 0,
          left: x,
          width: 3,
          background: RHINE.accent,
          opacity: alpha,
        }}
      />
    </AbsoluteFill>
  );
};

/**
 * Restrained R4 full-frame impact slam (strictly budgeted: Hero90 <=2, Sizzle40 <=3).
 * Brief 6-frame architectural scale snap + crisp 1px orange perimeter pulse, ZERO glow spam.
 */
export const FullFrameSlamEnvelope: React.FC<{
  active?: boolean;
  children: React.ReactNode;
}> = ({ active = false, children }) => {
  const frame = useCurrentFrame();
  if (!active || frame > 14) {
    return <AbsoluteFill>{children}</AbsoluteFill>;
  }
  const slamScale = interpolate(frame, [0, 3, 14], [1.032, 1.012, 1.0], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
    easing: Easing.bezier(0.16, 1, 0.3, 1),
  });
  const borderAlpha = interpolate(frame, [0, 2, 10], [0.9, 0.55, 0], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });

  return (
    <AbsoluteFill style={{ overflow: 'hidden' }}>
      <AbsoluteFill style={{ transform: `scale(${slamScale.toFixed(4)})` }}>
        {children}
      </AbsoluteFill>
      {borderAlpha > 0.01 && (
        <AbsoluteFill
          style={{
            border: `3px solid rgba(255, 106, 0, ${borderAlpha.toFixed(3)})`,
            pointerEvents: 'none',
          }}
        />
      )}
    </AbsoluteFill>
  );
};

export const secDurToFrames = (s: number) => Math.max(1, Math.round(s * VIDEO_FPS));
