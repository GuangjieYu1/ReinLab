import { memo, useCallback, useEffect, useRef } from 'react';
import type { SerpentineLayoutResult } from '../layout/serpentineLayout';
import type { SubsystemEnclosure } from '../layout/topologyFold';
import {
  useCockpitFrame,
  type MicroCameraState,
  type XRayConductor,
} from '../runtime/xrayConductor';

export interface MicroMiniMapProps {
  layout: SerpentineLayoutResult;
  enclosures: readonly SubsystemEnclosure[];
  viewportWidth: number;
  viewportHeight: number;
  conductor: XRayConductor;
  onResetCamera: () => void;
  onCollapseToMacro: () => void;
}

const SVG_W = 168;
const SVG_H = 96;

function healthFill(health: string | undefined, isSideTap: boolean): string {
  if (health === 'critical') return 'var(--ck-sev-critical)';
  if (health === 'warning') return 'var(--ck-sev-warn)';
  if (isSideTap) return 'var(--ck-track-side-tap, var(--ck-sev-warn))';
  if (health === 'ok' || health === 'running') return 'var(--ck-sev-ok)';
  return 'var(--ck-accent)';
}

/**
 * Pure-SVG Architectural Mini-Map HUD for `L2_MICRO` large-canvas roaming (ZERO WebGL).
 *
 * Updates the live viewport lens rectangle imperatively via `conductor.subscribeMicroCamera`
 * so dragging or panning runs at 60fps with ZERO React re-renders.
 */
const MicroMiniMap = memo(function MicroMiniMap({
  layout,
  enclosures,
  viewportWidth,
  viewportHeight,
  conductor,
  onResetCamera,
  onCollapseToMacro,
}: MicroMiniMapProps) {
  const frame = useCockpitFrame(conductor);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const lensRef = useRef<SVGRectElement | null>(null);
  const draggingRef = useRef<boolean>(false);

  const worldW = Math.max(1, layout.viewport.width);
  const worldH = Math.max(1, layout.viewport.height);
  const scaleX = SVG_W / worldW;
  const scaleY = SVG_H / worldH;

  const syncLens = useCallback(
    (cam: MicroCameraState) => {
      const rectEl = lensRef.current;
      if (!rectEl) return;
      const safeScale = Math.max(0.25, cam.scale || 1);
      const visW = viewportWidth / safeScale;
      const visH = viewportHeight / safeScale;
      const worldLeft = -cam.panX / safeScale;
      const worldTop = -cam.panY / safeScale;

      const rx = Math.max(0.5, Math.min(SVG_W - 8, worldLeft * scaleX));
      const ry = Math.max(0.5, Math.min(SVG_H - 6, worldTop * scaleY));
      const rw = Math.max(8, Math.min(SVG_W - rx - 0.5, visW * scaleX));
      const rh = Math.max(6, Math.min(SVG_H - ry - 0.5, visH * scaleY));

      rectEl.setAttribute('x', rx.toFixed(1));
      rectEl.setAttribute('y', ry.toFixed(1));
      rectEl.setAttribute('width', rw.toFixed(1));
      rectEl.setAttribute('height', rh.toFixed(1));
    },
    [viewportWidth, viewportHeight, scaleX, scaleY],
  );

  useEffect(() => {
    syncLens(conductor.getMicroCamera());
    return conductor.subscribeMicroCamera(syncLens);
  }, [conductor, syncLens]);

  const panToClientPoint = useCallback(
    (clientX: number, clientY: number) => {
      const svg = svgRef.current;
      if (!svg) return;
      const bounds = svg.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return;
      const normX = Math.max(0, Math.min(1, (clientX - bounds.left) / bounds.width));
      const normY = Math.max(0, Math.min(1, (clientY - bounds.top) / bounds.height));
      const targetWorldX = normX * worldW;
      const targetWorldY = normY * worldH;
      const cam = conductor.getMicroCamera();
      const safeScale = Math.max(0.25, cam.scale || 1);
      const nextPanX = viewportWidth / 2 - targetWorldX * safeScale;
      const nextPanY = viewportHeight / 2 - targetWorldY * safeScale;
      conductor.setMicroCamera(nextPanX, nextPanY, cam.scale);
    },
    [conductor, worldW, worldH, viewportWidth, viewportHeight],
  );

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (!draggingRef.current) return;
      panToClientPoint(e.clientX, e.clientY);
    };
    const onUp = () => {
      draggingRef.current = false;
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [panToClientPoint]);

  return (
    <aside
      className="cp-minimap"
      aria-label="L2 微观电路鸟瞰导航图"
      onPointerDown={e => e.stopPropagation()}
      onWheel={e => e.stopPropagation()}
    >
      <div className="cp-minimap-head">
        <span>MINI-MAP · {layout.nodeList.length}N</span>
        <div className="cp-minimap-actions">
          <button type="button" onClick={onResetCamera} title="视角居中复位">
            复位
          </button>
          <button
            type="button"
            className="is-macro"
            onClick={onCollapseToMacro}
            title="合并回 L0 宏观子系统总览"
          >
            ▲ 合并回宏观
          </button>
        </div>
      </div>

      <svg
        ref={svgRef}
        className="cp-minimap-svg"
        width={SVG_W}
        height={SVG_H}
        viewBox={`0 0 ${SVG_W} ${SVG_H}`}
        onPointerDown={e => {
          if (e.button !== 0) return;
          e.preventDefault();
          e.stopPropagation();
          draggingRef.current = true;
          panToClientPoint(e.clientX, e.clientY);
        }}
      >
        {/* Subtle blueprint grid */}
        <rect x="0.5" y="0.5" width={SVG_W - 1} height={SVG_H - 1} fill="none" stroke="var(--ck-border-subtle)" strokeWidth="0.7" />

        {/* Subsystem zone footprints */}
        {enclosures.map((enc, encIdx) => (
          <g key={`${enc.subsystemId}:${encIdx}`}>
            <rect
              x={(enc.x * scaleX).toFixed(1)}
              y={(enc.y * scaleY).toFixed(1)}
              width={Math.max(4, enc.w * scaleX).toFixed(1)}
              height={Math.max(4, enc.h * scaleY).toFixed(1)}
              fill="var(--ck-enclosure-bg)"
              stroke="var(--ck-enclosure-border)"
              strokeWidth="0.7"
              strokeDasharray="2 1.5"
            />
            <text
              x={(enc.x * scaleX + 2.5).toFixed(1)}
              y={(enc.y * scaleY + 6.5).toFixed(1)}
              fontSize="5.5"
              fontWeight="700"
              fontFamily="var(--ck-font-mono)"
              fill="var(--ck-enclosure-label)"
            >
              {enc.code}
            </text>
          </g>
        ))}

        {/* Central Hero Cavity footprint */}
        <rect
          x={(layout.cavity.x * scaleX).toFixed(1)}
          y={(layout.cavity.y * scaleY).toFixed(1)}
          width={Math.max(8, layout.cavity.w * scaleX).toFixed(1)}
          height={Math.max(8, layout.cavity.h * scaleY).toFixed(1)}
          fill="var(--ck-bg-well)"
          stroke="var(--ck-border-strong)"
          strokeWidth="0.8"
        />

        {/* Miniature Nodes colored by live health */}
        {layout.nodeList.map(box => {
          const h = frame?.nodeFrames[box.nodeId]?.health;
          const isCrit = h === 'critical';
          return (
            <rect
              key={box.nodeId}
              x={(box.x * scaleX).toFixed(1)}
              y={(box.y * scaleY).toFixed(1)}
              width={Math.max(isCrit ? 4.5 : 3.4, box.w * scaleX).toFixed(1)}
              height={Math.max(isCrit ? 3.4 : 2.6, box.h * scaleY).toFixed(1)}
              rx="0.6"
              fill={healthFill(h, box.isSideTap)}
              fillOpacity={isCrit ? 1 : 0.86}
            />
          );
        })}

        {/* Live Draggable Viewport Lens Rectangle (60fps imperative!) */}
        <rect
          ref={lensRef}
          className="cp-minimap-lens"
          x="1"
          y="1"
          width="60"
          height="40"
          fill="var(--ck-minimap-viewport)"
          fillOpacity="0.16"
          stroke="var(--ck-minimap-viewport)"
          strokeWidth="1.4"
        />
      </svg>
    </aside>
  );
});

export default MicroMiniMap;
