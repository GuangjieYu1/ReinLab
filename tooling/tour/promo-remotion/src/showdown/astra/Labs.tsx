import React from 'react';
import { AbsoluteFill, useCurrentFrame } from 'remotion';
import { DigitRoll } from '../../shotcraft/DigitRoll';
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
  lime,
  Line,
  mix,
  mono,
  orange,
  paper,
  phase,
  Shade,
} from './Frame';
import { span } from './timeline';

export const Scout: React.FC = () => {
  const f = useCurrentFrame();
  const q = phase(f, 0, 30, coast);
  return (
    <AbsoluteFill style={{ background: ink }}>
      <Film id="expl-dalian-flight" length={span(30, 35)} start={18} />
      <Shade bg="linear-gradient(90deg,#101011 0%,#101011 30%,#101011bb 39%,transparent 55%)" />
      <div style={at(93, 263)}>
        <Folio code="EXPL" name="摄影" light />
        <div style={{ height: 58 }} />
        <Line size={111} delay={-8}>
          去大连，
        </Line>
        <Line size={111} delay={6} color={orange}>
          在哪拍？
        </Line>
      </div>
      <div style={{ ...at(97, 781, 390 * q, 6), background: orange }} />
    </AbsoluteFill>
  );
};

export const Sun: React.FC = () => {
  const f = useCurrentFrame();
  const p = phase(f, 0, 53, coast);
  const a = phase(f, 24, 81);
  return (
    <AbsoluteFill style={{ background: paper, color: ink }}>
      <Cam id="04-expl-whitebox" keys={[key(0, 750, 500, 1.91, -6, 7), key(53, 858, 523, 1.615)]} ease={coast}>
        <svg style={at(0, 0, 1920, 1080)}>
          <path
            d="M860 521L783 358"
            pathLength={1}
            stroke={orange}
            strokeWidth={4}
            strokeDasharray={1}
            strokeDashoffset={1 - a}
          />
          <circle cx={860} cy={521} r={mix(101, 24, p)} fill="none" stroke={orange} strokeWidth={4} />
          <circle cx={860} cy={521} r={7} fill={ink} />
        </svg>
      </Cam>
      <div style={{ ...at(0, 0, 1920, 240), background: paper, borderBottom: '3px solid ' + ink }}>
        <div style={at(87, 58)}>
          <Line size={96} delay={-9}>
            先看光影，再定机位
          </Line>
        </div>
        <div style={{ ...at(1255, 73), fontFamily: mono, fontWeight: 700, fontSize: 70 }}>
          16:05 <span style={{ color: orange }}>/</span> 35mm
        </div>
      </div>
      <div style={{ ...at(0, 818, 1920, 262), background: ink, color: paper }}>
        <div style={at(88, 51)}>
          <Folio code="EXPL" name="星海公园" light />
        </div>
        <div style={{ ...at(87, 119), fontSize: 64, fontWeight: 700 }}>1,016 栋建筑的日照模拟</div>
        {[0, 1].map((i) => (
          <div
            key={i}
            style={{
              ...at(1076 + i * 391, 18 + 280 * (1 - phase(f, 12 + i * 6, 47 + i * 6, coast)), 367, 226),
              overflow: 'hidden',
            }}
          >
            <Cutout id="04-expl-whitebox" box={[666 + i * 199, 864, 186, 122]} z={1.98} />
          </div>
        ))}
      </div>
    </AbsoluteFill>
  );
};

export const Research: React.FC = () => {
  const f = useCurrentFrame();
  return (
    <AbsoluteFill style={{ background: ink }}>
      <div style={at(94, 81)}>
        <Folio code="RSCH" name="研究" light />
      </div>
      <div style={at(88, 176)}>
        <Line size={121} delay={-10}>
          游戏防沉迷，漏洞在哪？
        </Line>
      </div>
      <div style={{ ...at(0, 405, 1920, 675), overflow: 'hidden', background: paper }}>
        <div style={{ ...at(0, 0), opacity: 0.97 }}>
          <Cutout id="01-rsch-swarm" box={[0, 55, 1150, 403]} z={1.675} />
        </div>
        {[0, 1, 2].map((i) => {
          const p = phase(f, 11 + i * 8, 45 + i * 8, coast);
          return (
            <div key={i} style={{ ...at(452 + i * 491, 379, 478, 315), background: '#efede7' }}>
              <div
                style={{ ...at(0, 375 * (1 - p), 478, 308), overflow: 'hidden', borderTop: '7px solid ' + orange }}
              >
                <Cutout id="01-rsch-swarm" box={[271 + i * 293, 285, 285, 184]} z={1.676} />
              </div>
            </div>
          );
        })}
        <div
          style={{
            ...at(451, 84, 1469, 284),
            background: ink,
            display: 'flex',
            alignItems: 'center',
            paddingLeft: 43,
            gap: 20,
            fontSize: 80,
            fontWeight: 800,
          }}
        >
          <span style={{ fontFamily: mono }}>
            <DigitRoll value="6" fontSize={128} color={orange} delay={7} />
          </span>{' '}
          个智能体并行查证
        </div>
      </div>
    </AbsoluteFill>
  );
};

export const Cite: React.FC = () => {
  const f = useCurrentFrame();
  const paperIn = phase(f, span(45, 48) - 9, span(45, 48) + 18);
  const pointer = phase(f, 12, span(45, 48) - 9, coast);
  return (
    <AbsoluteFill style={{ background: paper, color: ink }}>
      <Cam id="01-rsch-master" keys={[key(0, 1010, 520, 1.14), key(51, 1100, 662, 1.69)]} ease={coast}>
        <div style={{ ...at(712, 776, 342 * phase(f, 20, 50), 4), background: orange, opacity: 0.82 }} />
        <div style={{ ...at(1259, 767, 36, 36), border: '3px solid ' + orange, opacity: phase(f, 31, 47) }} />
        <Cursor
          x={mix(1384, 1275, pointer)}
          y={mix(972, 796, pointer)}
          click={phase(f, span(45, 48) - 14, span(45, 48) + 4)}
          size={36}
        />
      </Cam>
      <div style={{ ...at(0, 0, 1920, 235), background: ink, color: paper }}>
        <div style={at(90, 51)}>
          <Line delay={-11} size={99}>
            报告里有 <span style={{ color: orange }}>28</span> 处可追溯引用
          </Line>
        </div>
      </div>
      <div
        style={{ ...at(0, 1080 - 845 * paperIn, 1920, 845), background: paper, boxShadow: '0 -15px 60px #0002' }}
      >
        <div style={at(77, 53)}>
          <Line delay={span(45, 48)} size={79}>
            借用成人身份，绕过限制
          </Line>
        </div>
        <div
          style={{
            ...at(79, 211, 1762, 475),
            overflow: 'hidden',
            background: ink,
            color: paper,
            padding: '52px 58px',
          }}
        >
          <div style={{ fontSize: 56, fontWeight: 700, marginBottom: 28 }}>
            <span style={{ color: orange }}>〔1〕</span>核对出处与适用范围
          </div>
          <div style={{ position: 'relative', overflow: 'hidden', width: 1643, height: 242 }}>
            <Cutout id="01-rsch-master" box={[704, 817, 723, 107]} z={2.275} />
            <div style={{ ...at(133, 151, 475 * phase(f, 106, 132), 6), background: orange }} />
          </div>
        </div>
      </div>
    </AbsoluteFill>
  );
};

export const Learn: React.FC = () => {
  const f = useCurrentFrame(),
    p = phase(f, 0, 75, coast);
  return (
    <AbsoluteFill>
      <Cam id="02-curr-skillmap" keys={[key(0, 535, 515, 2, 7, 4), key(75, 809, 522, 1.24)]} ease={coast}>
        <svg style={at(0, 0, 1920, 1080)}>
          <path
            d="M301 573 Q443 728 568 598 Q690 715 836 584 Q960 718 1096 594 Q1240 718 1366 587"
            stroke={orange}
            strokeWidth={5}
            pathLength={1}
            strokeDasharray={1}
            strokeDashoffset={1 - phase(f, 29, 91)}
            fill="none"
          />
        </svg>
      </Cam>
      <div style={{ ...at(0, 0, 1920, 278), color: paper, background: ink }}>
        <div style={at(85, 49)}>
          <Folio code="CURR" name="课程" light />
        </div>
        <div style={at(76, 105)}>
          <Line size={102} delay={-8}>
            想从零学苏美尔语？
          </Line>
        </div>
        <div style={{ ...at(1250, 115), fontSize: 79, fontWeight: 750, opacity: p }}>
          分 <span style={{ color: orange }}>5</span> 阶段学
        </div>
      </div>
    </AbsoluteFill>
  );
};

export const Board: React.FC = () => {
  const f = useCurrentFrame();
  return (
    <AbsoluteFill style={{ color: ink }}>
      <Cam id="02-curr-deeplearn" keys={[key(0, 837, 555, 1.34), key(span(57, 60), 826, 562, 1.46)]} ease={coast}>
        <svg style={at(0, 0, 1920, 1080)}>
          <path
            d="M472 636C451 544 764 549 757 627S431 694 476 599L523 575"
            stroke={orange}
            fill="none"
            strokeWidth={6}
            strokeLinecap="round"
            pathLength={1}
            strokeDasharray={1}
            strokeDashoffset={1 - phase(f, 7, 49, coast)}
          />
        </svg>
      </Cam>
      <div style={{ ...at(0, 0, 1920, 230), background: paper, borderBottom: '3px solid ' + ink }}>
        <div style={at(86, 49)}>
          <Line size={98} delay={-8}>
            看图读懂语法
          </Line>
        </div>
      </div>
    </AbsoluteFill>
  );
};

export const Practice: React.FC = () => {
  const f = useCurrentFrame();
  const p = phase(f, 4, 43, coast);
  return (
    <AbsoluteFill style={{ background: paper, color: ink }}>
      <div style={{ ...at(0, 0, 1920, 268), background: ink, color: paper }}>
        <div style={at(83, 65)}>
          <Line size={97} delay={-10}>
            点选<span style={{ color: orange }}>角色</span>，查看词尾标记
          </Line>
        </div>
      </div>
      <div style={{ ...at(98, 299), overflow: 'hidden', width: 1726, height: 749 }}>
        <Cutout id="02-curr-interactive" box={[55, 182, 766, 334]} z={2.25} />
        <div style={{ ...at(1086, 574, 271 * phase(f, 47, 83), 6), background: orange }} />
        <div
          style={{
            ...at(1063, 352, 617, 241),
            background: '#fcfaf5',
            clipPath: 'inset(' + 100 * phase(f, 42, 62, coast) + '% 0 0 0)',
          }}
        />
        <Cursor x={mix(1680, 1410, p)} y={mix(565, 302, p)} click={phase(f, 42, 64, coast)} size={67} />
      </div>
    </AbsoluteFill>
  );
};

export const Code: React.FC = () => {
  const f = useCurrentFrame();
  return (
    <AbsoluteFill style={{ background: ink }}>
      <div style={at(85, 76)}>
        <Folio code="ENGR" name="工程" light />
      </div>
      <div style={at(78, 164)}>
        <Line size={113} delay={-9}>
          修好表格右侧溢出
        </Line>
      </div>
      <div style={{ ...at(1320, 121), fontSize: 65, fontWeight: 700 }}>
        <span style={{ fontSize: 128, color: orange }}>26</span> 个仓库
      </div>
      <div style={{ ...at(0, 390, 1920, 690), overflow: 'hidden' }}>
        <div style={{ ...at(0, -128), height: 1080, width: 1920 }}>
          <Cam id="05-engr-blueprint" keys={[key(0, 1150, 532, 1.59, -6, 3), key(68, 960, 540, 1)]} ease={coast} />
        </div>
        <div
          style={{
            ...at(0, 0, 1920, 690),
            background: 'linear-gradient(90deg, transparent 80%, #ff6a0033)',
            borderRight: '6px solid ' + orange,
            transform: 'translateX(' + mix(-100, 23, phase(f, 0, 84)) + '%)',
          }}
        />
      </div>
    </AbsoluteFill>
  );
};

export const Patch: React.FC = () => {
  const f = useCurrentFrame();
  const p = phase(f, 4, 49, coast);
  return (
    <AbsoluteFill>
      <Cam id="05-engr-kanban" keys={[key(0, 1230, 380, 1.68), key(41, 1372, 286, 1.95)]} ease={coast}>
        <Cursor x={mix(1468, 1229, p)} y={mix(464, 276, p)} size={32} click={phase(f, 48, 66)} />
      </Cam>
      <div style={{ ...at(0, 774, 1920, 306), background: ink, padding: '76px 88px' }}>
        <Line size={100} delay={-10}>
          修复已提交，<span style={{ color: orange }}>去验收</span>
        </Line>
      </div>
    </AbsoluteFill>
  );
};

export const Verify: React.FC = () => {
  const f = useCurrentFrame();
  const p = phase(f, 14, 49, coast);
  return (
    <AbsoluteFill style={{ background: ink }}>
      <div style={{ ...at(0, 0, 1112, 1080), overflow: 'hidden' }}>
        <div style={at(-44, 0)}>
          <Cutout id="05-engr-pass" box={[0, 86, 1200, 965]} z={0.964} />
        </div>
        <div style={{ ...at(1073, 375, 7, 528 * p), background: orange }} />
      </div>
      <div style={{ ...at(66, 970), fontSize: 51, fontWeight: 700 }}>加价规则表 · 1,259 格</div>
      <div style={at(1180, 108)}>
        <Folio code="ENGR" name="实测" light />
      </div>
      <div style={at(1174, 211)}>
        <Line size={88} delay={-8}>
          浏览器验收
        </Line>
      </div>
      <div style={{ ...at(1181, 387, 662, 335), overflow: 'hidden' }}>
        <Cutout id="05-engr-pass" box={[1208, 184, 692, 205]} z={0.96} />
      </div>
      <div style={{ ...at(1184, 623), fontFamily: mono, fontSize: 48, fontWeight: 700, color: paper }}>
        TC-TOUR-01
      </div>
      <div
        style={{
          ...at(1178, 733, 660, 224),
          background: lime,
          color: ink,
          clipPath: 'inset(0 ' + (1 - p) * 100 + '% 0 0)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 40,
        }}
      >
        <svg width={117} height={95}>
          <path d="M8 45L44 80L108 10" stroke={ink} strokeWidth={18} fill="none" />
        </svg>
        <span style={{ fontSize: 140, fontWeight: 850 }}>通过</span>
      </div>
    </AbsoluteFill>
  );
};
