import React from 'react';
import { AbsoluteFill, Easing, Img, OffthreadVideo, staticFile, useCurrentFrame } from 'remotion';
import { PageCam, type CamKey } from '../../shotcraft/PageCam';
import { clip, screen } from './timeline';

export const ink = '#101011',
  paper = '#f4f3ed',
  orange = '#ff6a00',
  lime = '#c2f63a';
export const sans = '"Helvetica Neue", "PingFang SC", "Hiragino Sans GB", system-ui, sans-serif';
export const mono = '"SF Mono", Menlo, ui-monospace, monospace';
export const mix = (a: number, b: number, p: number) => a + (b - a) * p;
export const unit = (v: number) => Math.max(0, Math.min(1, v));
export const glide = Easing.bezier(0.67, 0, 0.17, 1);
export const coast = Easing.bezier(0.18, 0.78, 0.22, 1);
export const phase = (f: number, a: number, b: number, ease = glide) => ease(unit((f - a) / (b - a)));
export const at = (left: number, top: number, width?: number, height?: number): React.CSSProperties => ({
  position: 'absolute',
  left,
  top,
  width,
  height,
});
export const key = (frame: number, cx: number, cy: number, zoom: number, rotY = 0, rotX = 0): CamKey => ({
  frame,
  cx,
  cy,
  zoom,
  rotY,
  rotX,
  persp: 2100,
});

// Even a level shot needs rotY:0 to select PageCam's CSS zoom path.
export const Cam: React.FC<
  React.PropsWithChildren<{ id: string; keys: CamKey[]; ease?: (v: number) => number }>
> = ({ id, keys, ease = glide, children }) => (
  <PageCam pageH={1080} src={screen(id)} keys={keys} ease={ease}>
    {children}
  </PageCam>
);

// Crop in the same CSS coordinates as PageCam, preserving 2x source detail.
export const Cutout: React.FC<{ id: string; box: [number, number, number, number]; z: number }> = ({
  id,
  box: [x, y, w, h],
  z,
}) => (
  <div style={{ ...at(0, 0, w, h), zoom: z, overflow: 'hidden' }}>
    <Img src={staticFile(screen(id))} style={at(-x, -y, 1920, 1080)} />
  </div>
);

export const Film: React.FC<{ id: string; length: number; start?: number }> = ({ id, length, start = 0 }) => (
  <OffthreadVideo
    src={staticFile(clip(id, start, length))}
    muted
    playbackRate={1}
    trimBefore={start}
    style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }}
  />
);

export const Return: React.FC<{ size?: number; press?: number }> = ({ size = 96, press = 0 }) => (
  <svg
    viewBox="0 0 100 100"
    width={size}
    height={size}
    style={{ display: 'block', transform: 'translateY(' + press * 6 + 'px)' }}
  >
    <rect x="0" y="0" width="100" height="100" rx="10" fill={press > 0.4 ? paper : orange} />
    <path d="M75 25V56H26M45 35L24 56L45 77" stroke={ink} fill="none" strokeWidth="8" />
  </svg>
);

export const Line: React.FC<
  React.PropsWithChildren<{ delay?: number; size?: number; color?: string; duration?: number }>
> = ({ delay = 0, size = 102, color, children, duration = 23 }) => {
  const p = phase(useCurrentFrame(), delay, delay + duration, coast);
  return (
    <div
      style={{
        overflow: 'hidden',
        whiteSpace: 'nowrap',
        fontSize: size,
        fontWeight: 850,
        letterSpacing: '-.045em',
        lineHeight: 1.24,
        color,
      }}
    >
      <div style={{ transform: 'translateY(' + 112 * (1 - p) + '%)' }}>{children}</div>
    </div>
  );
};

// Section folios double as the five spines in the closing contact sheet.
export const Folio: React.FC<{ code: string; name: string; light?: boolean }> = ({ code, name, light }) => (
  <div
    style={{
      display: 'flex',
      gap: 20,
      alignItems: 'center',
      fontWeight: 650,
      fontSize: 40,
      color: light ? paper : ink,
      lineHeight: 1.2,
    }}
  >
    <span
      style={{
        display: 'inline-block',
        width: 25,
        height: 34,
        background: orange,
        transform: 'skewX(-16deg)',
        marginLeft: 5,
      }}
    />
    <span style={{ fontFamily: mono, fontSize: 39 }}>{code}</span>
    <span>{name}</span>
  </div>
);

export const Cursor: React.FC<{ x: number; y: number; click: number; size?: number }> = ({
  x,
  y,
  click,
  size = 60,
}) => (
  <div style={{ ...at(x, y), pointerEvents: 'none' }}>
    <div
      style={{
        ...at(-12 - 52 * click, -12 - 52 * click, 24 + 104 * click, 24 + 104 * click),
        borderRadius: '50%',
        border: '5px solid ' + orange,
        opacity: 4 * click * (1 - click),
      }}
    />
    <svg
      viewBox="-4 -4 52 64"
      width={size}
      height={(size * 64) / 52}
      style={{ filter: 'drop-shadow(0px 3px 3px #0005)' }}
    >
      <path d="M0 0L42 29L23 32L12 51Z" strokeLinejoin="round" strokeWidth="4" fill={ink} stroke="white" />
    </svg>
  </div>
);

export const Shade: React.FC<{ bg: string }> = ({ bg }) => <AbsoluteFill style={{ background: bg }} />;
