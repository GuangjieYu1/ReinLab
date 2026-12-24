import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { AutomationCockpit } from '../../../../../data/automation-live';
import {
  useCockpitFrame,
  type XRayConductor,
} from '../runtime/xrayConductor';

export interface MarqueeTickerProps {
  conductor: XRayConductor;
  reduced?: boolean;
}

const BASE_SPEED_PX_PER_SEC = 44;
const MIN_COMMIT_DWELL_MS = 12_000;

function extractTickerItems(frame: AutomationCockpit.CockpitFrame | null): AutomationCockpit.TickerItem[] {
  if (!frame) return [];
  if (frame.tickerItems && frame.tickerItems.length > 0) return frame.tickerItems;
  if (frame.entities.length === 0) return [];
  return frame.entities.slice(0, 8).map((ent, idx) => ({
    id: `fallback-${ent.entityKey}-${idx}`,
    tag: ent.status === 'critical' ? 'CRIT' : ent.status === 'warn' ? 'WARN' : 'TRACK',
    text: `${ent.label}${ent.sublabel ? ` · ${ent.sublabel}` : ''}`,
    severity: ent.status === 'critical' ? 'critical' : ent.status === 'warn' ? 'warn' : 'ok',
    entityKey: ent.entityKey,
  }));
}

/**
 * Zero-Flicker Butter-Smooth Top Marquee Ticker.
 *
 * Uses a pure `requestAnimationFrame` pixel-offset loop (`translate3d`) with
 * zero CSS percentage keyframes and deferred SSE item commits (only swapped on
 * initial hydration, flow switch, or cleanly at wrap boundary after >=12s dwell)
 * so scroll position NEVER resets, NEVER jumps, and NEVER flickers on 3s ticks.
 */
export const MarqueeTicker = memo(function MarqueeTicker({
  conductor,
  reduced = false,
}: MarqueeTickerProps) {
  const frame = useCockpitFrame(conductor);
  const incomingItems = useMemo(() => extractTickerItems(frame), [frame]);
  const badge = frame?.tickerBadge || 'FLOW LIVE';
  const flowDigest = frame?.flowDigest ?? '';

  const [displayedItems, setDisplayedItems] = useState<AutomationCockpit.TickerItem[]>([]);
  const pendingItemsRef = useRef<AutomationCockpit.TickerItem[] | null>(null);
  const lastDigestRef = useRef<string>('');
  const lastCommitTsRef = useRef<number>(0);

  const trackRef = useRef<HTMLDivElement | null>(null);
  const groupARef = useRef<HTMLDivElement | null>(null);
  const offsetRef = useRef<number>(0);
  const halfWidthRef = useRef<number>(0);
  const hoveredRef = useRef<boolean>(false);
  const currentSpeedRef = useRef<number>(BASE_SPEED_PX_PER_SEC);
  const displayedLenRef = useRef<number>(0);
  displayedLenRef.current = displayedItems.length;

  // Stage incoming SSE ticker items without jolting the live scroll track
  useEffect(() => {
    if (incomingItems.length === 0) return;

    const now = performance.now();
    const digestChanged = Boolean(flowDigest && flowDigest !== lastDigestRef.current);

    if (displayedLenRef.current === 0 || digestChanged) {
      lastDigestRef.current = flowDigest;
      lastCommitTsRef.current = now;
      pendingItemsRef.current = null;
      if (digestChanged) {
        offsetRef.current = 0;
        if (trackRef.current) {
          trackRef.current.style.transform = 'translate3d(0px, 0, 0)';
        }
      }
      setDisplayedItems(incomingItems);
      return;
    }

    // Defer mid-stream updates until a clean wrap boundary (or >=12s dwell)
    pendingItemsRef.current = incomingItems;
  }, [incomingItems, flowDigest]);

  // Keep measured half-width strictly accurate across font/item updates without resetting offset
  useEffect(() => {
    const el = groupARef.current;
    if (!el) return;
    const measure = () => {
      const w = el.getBoundingClientRect().width;
      if (w > 20) {
        halfWidthRef.current = w;
        if (offsetRef.current >= w) {
          offsetRef.current = offsetRef.current % w;
        }
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [displayedItems]);

  // Pure rAF monotonic pixel translation loop
  useEffect(() => {
    if (reduced) {
      if (trackRef.current) trackRef.current.style.transform = 'translate3d(0px, 0, 0)';
      return;
    }

    let rafId = 0;
    let lastTs = performance.now();

    const step = (now: number) => {
      const dt = Math.min(0.05, Math.max(0, (now - lastTs) / 1000));
      lastTs = now;

      const targetSpeed = hoveredRef.current ? 0 : BASE_SPEED_PX_PER_SEC;
      // Smooth exponential ease on hover pause / resume
      const blend = 1 - Math.exp(-dt * 12);
      currentSpeedRef.current += (targetSpeed - currentSpeedRef.current) * blend;
      if (hoveredRef.current && currentSpeedRef.current < 0.25) {
        currentSpeedRef.current = 0;
      }

      const halfW = halfWidthRef.current;
      if (halfW > 20 && currentSpeedRef.current > 0) {
        const prevOffset = offsetRef.current;
        let nextOffset = prevOffset + currentSpeedRef.current * dt;
        let wrapped = false;
        if (nextOffset >= halfW) {
          nextOffset -= halfW;
          wrapped = true;
        }
        offsetRef.current = nextOffset;

        if (trackRef.current) {
          trackRef.current.style.transform = `translate3d(${(-nextOffset).toFixed(2)}px, 0, 0)`;
        }

        // Commit deferred SSE updates cleanly right at the seamless wrap seam after >=12s dwell
        if (
          wrapped &&
          pendingItemsRef.current &&
          now - lastCommitTsRef.current >= MIN_COMMIT_DWELL_MS
        ) {
          const next = pendingItemsRef.current;
          pendingItemsRef.current = null;
          lastCommitTsRef.current = now;
          setDisplayedItems(next);
        }
      }

      rafId = window.requestAnimationFrame(step);
    };

    rafId = window.requestAnimationFrame(step);
    return () => window.cancelAnimationFrame(rafId);
  }, [reduced]);

  return (
    <div
      className="cp-ticker"
      aria-label="实时遥测跑马灯"
      onMouseEnter={() => {
        hoveredRef.current = true;
      }}
      onMouseLeave={() => {
        hoveredRef.current = false;
      }}
    >
      <span className="cp-ticker-badge">
        <i aria-hidden="true" />
        {badge}
      </span>
      <div className="cp-ticker-viewport">
        {displayedItems.length === 0 ? (
          <div className="cp-ticker-empty">正在接入实时遥测流…</div>
        ) : (
          <div ref={trackRef} className="cp-ticker-track">
            {[0, 1].map(dup => (
              <div
                key={dup}
                ref={dup === 0 ? groupARef : undefined}
                className="cp-ticker-group"
                aria-hidden={dup === 1 || undefined}
              >
                {displayedItems.map(item => {
                  const clickable = Boolean(item.entityKey);
                  const content = (
                    <>
                      <em className="cp-ticker-tag" data-sev={item.severity}>
                        {item.tag}
                      </em>
                      <span className="cp-ticker-text">{item.text}</span>
                      <span className="cp-ticker-sep" aria-hidden="true">///</span>
                    </>
                  );
                  return clickable ? (
                    <button
                      key={`${dup}-${item.id}`}
                      type="button"
                      className="cp-ticker-item is-clickable"
                      tabIndex={dup === 1 ? -1 : 0}
                      onClick={() => item.entityKey && conductor.selectEntity(item.entityKey)}
                    >
                      {content}
                    </button>
                  ) : (
                    <span key={`${dup}-${item.id}`} className="cp-ticker-item">
                      {content}
                    </span>
                  );
                })}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
});

export default MarqueeTicker;
