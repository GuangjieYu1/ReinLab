import React from 'react';
import { AbsoluteFill, Img, interpolate, staticFile, useCurrentFrame } from 'remotion';
import { PageCam } from '../../../shotcraft/PageCam';
import { GoalCard, ProofStrip, StudioHeader } from '../components';
import { CLAMP, EASE, FONTS, SCREENS, TOKENS } from '../tokens';
import { SHOTS, localBeat } from '../timeline';

/**
 * 01 · RSCH 研究台 (v8..v20, 332f = 5.53s)
 * Beat 0..3:  Intent Card ("查清防沉迷立法 · 限预算 ¥20") over live dimmed Swarm
 * Beat 3..7:  6-Agent Swarm Comm Bus surging (2.5D oblique PageCam glide across 3 parallel lanes + audit bus)
 * Beat 7..12: WSJ-grade Master Report + Evidence Vault provenance dock + segmented proof strip
 */
export const StudioRschScene: React.FC = () => {
  const frame = useCurrentFrame();

  const bSwarm = localBeat(SHOTS.rsch, 11); // ~83
  const bMaster = localBeat(SHOTS.rsch, 15); // ~194
  const bVaultDock = localBeat(SHOTS.rsch, 17.5); // ~263

  const isMaster = frame >= bMaster;

  // Vault provenance card slides cleanly into right rail at bVaultDock
  const vaultSlide = interpolate(frame, [bVaultDock, bVaultDock + 18], [0, 1], {
    ...CLAMP,
    easing: EASE.heavyOut,
  });

  // Active telemetry pill during swarm surge
  const swarmTagIn = interpolate(frame, [bSwarm + 2, bSwarm + 16], [0, 1], {
    ...CLAMP,
    easing: EASE.outExpo,
  });

  return (
    <AbsoluteFill style={{ background: TOKENS.alabaster, overflow: 'hidden' }}>
      {!isMaster ? (
        <PageCam
          src={SCREENS.rschSwarm}
          pageH={1080}
          frame={frame}
          ease={EASE.camSmooth}
          keys={[
            { frame: 0, cx: 960, cy: 540, zoom: 1.04, rotX: 0, rotY: 0, persp: 1600 },
            { frame: bSwarm - 6, cx: 640, cy: 540, zoom: 1.28, rotX: 5, rotY: 7, persp: 1500 },
            { frame: bSwarm + 48, cx: 880, cy: 530, zoom: 1.22, rotX: 4, rotY: 2, persp: 1500 },
            { frame: bMaster, cx: 1220, cy: 500, zoom: 1.18, rotX: 2, rotY: -5, persp: 1500 },
          ]}
        />
      ) : (
        <PageCam
          src={SCREENS.rschMaster}
          pageH={1080}
          frame={frame - bMaster}
          ease={EASE.camSmooth}
          keys={[
            { frame: 0, cx: 1020, cy: 430, zoom: 1.18, rotX: 3, rotY: 2, persp: 1600 },
            { frame: 55, cx: 1120, cy: 465, zoom: 1.06, rotX: 0, rotY: 0, persp: 1600 },
            { frame: 140, cx: 1140, cy: 490, zoom: 1.04, rotX: 0, rotY: 0, persp: 1600 },
          ]}
        />
      )}

      {/* Swarm live status pill (top-right during swarm phase) */}
      {!isMaster && frame >= bSwarm && (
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
            display: 'flex',
            alignItems: 'center',
            gap: 14,
            opacity: swarmTagIn,
            transform: `translateX(${(1 - swarmTagIn) * 40}px)`,
            boxShadow: '0 16px 40px rgba(0,0,0,0.3)',
          }}
        >
          <span
            style={{
              width: 14,
              height: 14,
              borderRadius: '50%',
              background: TOKENS.orange,
              opacity: 0.55 + 0.45 * Math.sin(frame * 0.28),
            }}
          />
          <span
            style={{
              fontFamily: FONTS.sans,
              fontSize: 34,
              fontWeight: 800,
              color: '#FFFFFF',
            }}
          >
            6 路专家群研并发 · 交叉审校 284 条
          </span>
        </div>
      )}

      {/* Evidence Vault Proof Dock sliding cleanly in on right side during Master Report */}
      {isMaster && frame >= bVaultDock && (
        <div
          style={{
            position: 'absolute',
            right: 40,
            top: 104,
            width: 580,
            zIndex: 43,
            background: TOKENS.obsidian,
            border: '2px solid rgba(255,255,255,0.2)',
            borderTop: `6px solid ${TOKENS.orange}`,
            boxShadow: '0 28px 72px rgba(0, 0, 0, 0.45)',
            transform: `translateX(${(1 - vaultSlide) * 700}px)`,
            opacity: Math.min(1, vaultSlide * 1.4),
            overflow: 'hidden',
          }}
        >
          <div
            style={{
              padding: '14px 20px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              borderBottom: '1px solid rgba(255,255,255,0.14)',
            }}
          >
            <span
              style={{
                fontFamily: FONTS.mono,
                fontSize: 28,
                fontWeight: 800,
                color: TOKENS.orangeBright,
                whiteSpace: 'nowrap',
              }}
            >
              03 VAULT · 证据原件
            </span>
            <span
              style={{
                fontFamily: FONTS.mono,
                fontSize: 26,
                fontWeight: 800,
                color: TOKENS.emeraldBright,
                whiteSpace: 'nowrap',
              }}
            >
              28 VERIFIED
            </span>
          </div>
          <div style={{ width: 640, height: 470, overflow: 'hidden', position: 'relative' }}>
            <Img
              src={staticFile(SCREENS.rschVault)}
              style={{
                width: 1120,
                height: 630,
                objectFit: 'cover',
                objectPosition: 'left top',
                transform: 'translate(-20px, -68px)',
              }}
            />
          </div>
        </div>
      )}

      {/* Persistent Studio Header */}
      <StudioHeader index="01" code="RSCH" titleZh="研究工作台" frame={frame} />

      {/* Intent Focus Goal Card (v8..v11) */}
      <GoalCard
        studioTag="01 RSCH"
        intentLabel="研究目标"
        goalText="查清防沉迷立法 · 限预算 ¥20"
        subTags={['6 路群研并发', '逐条核对法规原件', '零幻觉引证']}
        exitAt={bSwarm - 12}
        frame={frame}
      />

      {/* Deliverable Payoff Proof Strip */}
      <ProofStrip
        eyebrow="RSCH // VERIFIED REPORT"
        headline="直出研报 · 28 条溯源原件"
        metrics={[
          { label: '6 Agents' },
          { label: '28 条引证', accent: 'orange' },
          { label: '¥20 封顶' },
        ]}
        enterAt={bMaster + 6}
        frame={frame}
      />
    </AbsoluteFill>
  );
};
