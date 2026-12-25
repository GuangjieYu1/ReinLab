import React from 'react';
import { AbsoluteFill, Easing, useCurrentFrame } from 'remotion';
import { velocityAt } from '../../shotcraft/helpers/motion';
import {
  at,
  Cam,
  coast,
  Cursor,
  Cutout,
  Film,
  Folio,
  ink,
  key,
  Line,
  mix,
  orange,
  paper,
  phase,
  Return,
  Shade,
} from './Frame';
import { beat, span } from './timeline';

const director = '03-crtv-3d-director';
export const Commission: React.FC = () => {
  const f = useCurrentFrame();
  const pull = phase(f, beat(4), beat(6));
  const fade = 1 - phase(f, beat(4) - 6, beat(4) + 12);
  const enter = phase(f, beat(4) - 5, beat(4), coast) - phase(f, beat(4), beat(4) + 8);
  // The entire opening shot docks into the real first thumbnail.
  return (
    <AbsoluteFill style={{ background: ink }}>
      {pull > 0 && (
        <>
          <div style={{ ...at(0, 369, 1920, 711), overflow: 'hidden' }}>
            <div style={{ ...at(67, 60) }}>
              <Cutout id={director} box={[0, 750, 1062, 298]} z={1.68} />
            </div>
          </div>
          <div style={{ ...at(67, 0, 1829, 370), background: ink, padding: '80px 0 0 40px' }}>
            <Folio code="CRTV" name="创作" light />
            <Line size={114} delay={beat(5)}>
              拆成 <span style={{ color: orange }}>8</span> 个分镜
            </Line>
          </div>
          {Array.from({ length: 6 }, (_, i) => (
            <div
              key={i}
              style={{
                ...at(67 + 1.68 * (8 + i * 176), 438, 281, 9),
                background: orange,
                transformOrigin: 'left',
                transform: 'scaleX(' + phase(f, beat(5) + i * 4, beat(5) + i * 4 + 17, coast) + ')',
              }}
            />
          ))}
        </>
      )}
      {pull < 1 && (
        <div
          style={{
            ...at(89 * pull, 454 * pull, mix(1920, 265.4, pull), mix(1080, 149.5, pull)),
            overflow: 'hidden',
          }}
        >
          <Film id="crtv-shot1-final" length={beat(6)} start={30} />
          <AbsoluteFill style={{ opacity: fade, width: 1920, height: 1080 }}>
            <Shade bg="linear-gradient(90deg,rgba(4,8,9,.81),rgba(7,10,13,.50) 36%,transparent 74%)" />
            <div style={{ ...at(100, 92), fontSize: 54, fontWeight: 750, letterSpacing: '-.05em' }}>
              ReinLab<span style={{ color: orange }}> / </span>AI 创作
            </div>
            <div
              style={{
                ...at(94, 405),
                fontSize: 117,
                fontWeight: 850,
                letterSpacing: '-.055em',
                lineHeight: 1.15,
              }}
            >
              给海洋博物馆
              <div style={{ display: 'flex', alignItems: 'center', gap: 38, marginTop: 16 }}>
                <span>
                  拍
                  {['支', '宣', '传', '片'].map((c, i) => (
                    <span key={c} style={{ opacity: phase(f, 5 + i * 5, 10 + i * 5, coast) }}>
                      {c}
                    </span>
                  ))}
                </span>
                <div style={{ opacity: phase(f, 22, 33) }}>
                  <Return size={102} press={enter} />
                </div>
              </div>
            </div>
            <div
              style={{
                ...at(100, 935),
                fontSize: 40,
                fontWeight: 550,
                display: 'flex',
                alignItems: 'center',
                gap: 16,
              }}
            >
              <span style={{ background: orange, width: 20, height: 20, borderRadius: 20 }} />
              天津 · 国家海洋博物馆
            </div>
          </AbsoluteFill>
        </div>
      )}
    </AbsoluteFill>
  );
};

export const Rehearse: React.FC = () => {
  const f = useCurrentFrame();
  const p = phase(f, 0, span(9, 12), coast);
  return (
    <AbsoluteFill>
      <Cam id={director} keys={[key(0, 774, 442, 1.3, -4), key(span(9, 12), 815, 443, 1.21)]} ease={coast}>
        <div style={{ ...at(0, 101, 1179, 650), overflow: 'hidden' }}>
          <Film id="crtv-shot6-previs" start={67} length={span(9, 12)} />
          <Shade bg="linear-gradient(0deg,#000b,transparent 47%)" />
          <div style={{ ...at(135, 512), fontSize: 76, color: paper, fontWeight: 750 }}>先在 3D 里试运镜</div>
        </div>
        <div style={{ ...at(1200, 414, 266, 224), border: '4px solid ' + orange, opacity: p }} />
      </Cam>
    </AbsoluteFill>
  );
};

// Shotcraft before-after-slider-scrub: fast throw, spring back, slow read.
// A final release takes the seam off the right edge on the bass entrance.
const split = (f: number) => {
  if (f < 45) return mix(8, 76, phase(f, 25, 45, Easing.out(Easing.cubic)));
  if (f < 63) return mix(76, 70, phase(f, 45, 63, Easing.inOut(Easing.cubic)));
  if (f < 151) return mix(70, 40, phase(f, 78, 151, Easing.inOut(Easing.quad)));
  return mix(40, 106, phase(f, 165, 186));
};
export const Develop: React.FC = () => {
  const f = useCurrentFrame();
  const x = split(f) * 19.2;
  const stretch = 1 + 0.18 * Math.min(1, velocityAt((t) => ({ x: split(t), y: 0 }), f).speed / 8);
  return (
    <AbsoluteFill>
      {x < 1920 && <Film id="crtv-shot8-previs" length={span(12, 20)} start={24} />}
      <AbsoluteFill style={{ clipPath: 'inset(0 ' + Math.max(0, 1920 - x) + 'px 0 0)' }}>
        <Film id="crtv-shot8-final" length={span(12, 20)} start={24} />
      </AbsoluteFill>
      <div style={{ ...at(x - 3, 0, 6, 1080), background: orange }}>
        <div
          style={{
            ...at(-39, 498, 84, 84),
            borderRadius: 50,
            background: orange,
            display: 'grid',
            placeItems: 'center',
            transform: 'scaleX(' + stretch + ')',
          }}
        >
          <svg width={52} height={36}>
            <path fill={ink} d="M2 18L20 3V33ZM50 18L32 3V33Z" />
          </svg>
        </div>
      </div>
      <div
        style={{
          ...at(84, 866),
          color: ink,
          padding: '9px 28px',
          fontSize: 76,
          fontWeight: 800,
          background: orange,
          opacity: phase(f, 28, 38) * (1 - phase(f, 177, 199)),
        }}
      >
        成片
      </div>
      <div
        style={{
          position: 'absolute',
          right: 84,
          top: 866,
          color: ink,
          padding: '9px 28px',
          fontSize: 76,
          fontWeight: 800,
          background: paper,
          opacity: 1 - phase(f, 158, 169),
        }}
      >
        3D 预演
      </div>
    </AbsoluteFill>
  );
};

export const Deliver: React.FC = () => {
  const f = useCurrentFrame(),
    fold = phase(f, span(24, 26) - 10, span(24, 26) + 21);
  const move = phase(f, 74, 111, coast);
  return (
    <AbsoluteFill style={{ background: ink }}>
      <div style={{ ...at(0, -232 * fold, 1920, 1080) }}>
        <Film id="crtv-shot7-final" start={41} length={span(24, 30)} />
      </div>
      <div style={{ ...at(0, 1080 - 457 * fold, 1920, 457), background: paper, overflow: 'hidden' }}>
        <div style={at(0, 235)}>
          <Cutout id={director} box={[0, 962, 985, 88]} z={2} />
        </div>
        <div style={at(0, 0)}>
          <Cutout id={director} box={[0, 753, 1061, 130]} z={1.81} />
        </div>
        <div
          style={{
            ...at(921, 234, 999, 223),
            background: ink,
            display: 'flex',
            alignItems: 'center',
            paddingLeft: 53,
            fontSize: 85,
            fontWeight: 800,
          }}
        >
          <span style={{ color: orange, marginRight: 25 }}>60 秒</span>成片，直接下载
        </div>
        <div style={{ ...at(564, 290, 285, 86), border: '5px solid ' + orange, opacity: phase(f, 84, 108) }} />
        <Cursor x={mix(1030, 697, move)} y={mix(507, 347, move)} click={phase(f, 111, 131, coast)} />
      </div>
    </AbsoluteFill>
  );
};
