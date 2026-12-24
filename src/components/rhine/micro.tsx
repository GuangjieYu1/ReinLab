import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';

/** Check system prefers-reduced-motion or nearest `[data-motion='reduce']` ancestor. */
export function prefersReducedMotion(el?: Element | null): boolean {
  if (typeof window === 'undefined') return true;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return true;
  if (el?.closest?.('[data-motion="reduce"]')) return true;
  return false;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

/* ───── 1. useSlidingBar ───── */

export interface UseSlidingBarOptions {
  /** Active item selector inside container. Defaults to `[aria-selected="true"], [aria-pressed="true"], [data-active="true"]`. */
  selector?: string;
  /** Suppress transition on first paint until initial layout measurement commits (default true). */
  noInitialTransition?: boolean;
}

export interface SlidingBarResult<C extends HTMLElement = HTMLDivElement> {
  containerRef: RefObject<C | null>;
  barRef: RefObject<HTMLSpanElement | null>;
  /** `true` once initial position is committed so transitions can engage with zero first-paint flicker. */
  ready: boolean;
  /** Manually re-measure active item geometry. */
  measure: () => void;
}

const DEFAULT_SLIDE_SELECTOR = '[aria-selected="true"], [aria-pressed="true"], [data-active="true"]';

export function useSlidingBar<C extends HTMLElement = HTMLDivElement>(
  deps: readonly unknown[] = [],
  options: UseSlidingBarOptions = {},
): SlidingBarResult<C> {
  const { selector = DEFAULT_SLIDE_SELECTOR, noInitialTransition = true } = options;
  const containerRef = useRef<C | null>(null);
  const barRef = useRef<HTMLSpanElement | null>(null);
  const [ready, setReady] = useState(!noInitialTransition);
  const readyRef = useRef(!noInitialTransition);

  const measure = useCallback(() => {
    const container = containerRef.current;
    const bar = barRef.current;
    if (!container || !bar) return;
    const active = container.querySelector<HTMLElement>(selector);
    if (!active) {
      bar.style.opacity = '0';
      bar.style.width = '0px';
      return;
    }
    const left = active.offsetParent === container
      ? active.offsetLeft
      : active.getBoundingClientRect().left - container.getBoundingClientRect().left + container.scrollLeft;
    const width = active.offsetWidth || active.getBoundingClientRect().width;
    bar.style.opacity = '1';
    bar.style.width = `${width}px`;
    bar.style.transform = `translate3d(${left}px, 0, 0)`;
  }, [selector]);

  useLayoutEffect(() => {
    const bar = barRef.current;
    if (bar && !readyRef.current) bar.dataset.ready = 'false';
    measure();
    if (!readyRef.current) {
      const raf = window.requestAnimationFrame(() => {
        readyRef.current = true;
        if (barRef.current) barRef.current.dataset.ready = 'true';
        setReady(true);
      });
      return () => window.cancelAnimationFrame(raf);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [measure, ...deps]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let cancelled = false;
    const active = container.querySelector<HTMLElement>(selector);
    const ro = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => { if (!cancelled) measure(); })
      : null;
    if (ro) {
      ro.observe(container);
      if (active) ro.observe(active);
    }
    const onResize = () => { if (!cancelled) measure(); };
    window.addEventListener('resize', onResize, { passive: true });
    const fonts = (document as Document & { fonts?: { ready?: Promise<unknown> } }).fonts;
    fonts?.ready?.then(() => { if (!cancelled) measure(); }).catch(() => {});
    return () => {
      cancelled = true;
      ro?.disconnect();
      window.removeEventListener('resize', onResize);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [measure, selector, ...deps]);

  return { containerRef, barRef, ready, measure };
}

/* ───── 2. useTiltCard ───── */

export interface UseTiltCardOptions {
  /** Max 3D tilt angle in degrees (default 4). */
  maxDeg?: number;
  /** Disable tilt & immediately clear tilt CSS variables (e.g. during WAAPI transitions). */
  disabled?: boolean;
}

export interface TiltCardBindings<T extends HTMLElement = HTMLDivElement> {
  ref: RefObject<T | null>;
  handlers: {
    onPointerEnter: (e: ReactPointerEvent<T>) => void;
    onPointerMove: (e: ReactPointerEvent<T>) => void;
    onPointerLeave: () => void;
  };
  /** Spread directly onto the card element alongside `className="rh-tilt"`. */
  tiltProps: {
    onPointerEnter: (e: ReactPointerEvent<T>) => void;
    onPointerMove: (e: ReactPointerEvent<T>) => void;
    onPointerLeave: () => void;
    'data-tilt-disabled'?: 'true';
  };
}

function resetTiltElement(el: HTMLElement | null) {
  if (!el) return;
  delete el.dataset.tilting;
  el.style.setProperty('--tilt-rx', '0deg');
  el.style.setProperty('--tilt-ry', '0deg');
  el.style.setProperty('--tilt-gx', '50%');
  el.style.setProperty('--tilt-gy', '50%');
}

export function useTiltCard<T extends HTMLElement = HTMLDivElement>(
  options: UseTiltCardOptions = {},
): TiltCardBindings<T> {
  const { maxDeg = 4, disabled = false } = options;
  const ref = useRef<T | null>(null);
  const lastElRef = useRef<T | null>(null);

  const getEl = () => ref.current ?? lastElRef.current;

  useEffect(() => {
    if (disabled) resetTiltElement(getEl());
  }, [disabled]);

  const onPointerEnter = useCallback((e: ReactPointerEvent<T>) => {
    lastElRef.current = e.currentTarget;
    if (disabled || e.pointerType === 'touch' || prefersReducedMotion(e.currentTarget)) return;
    e.currentTarget.dataset.tilting = 'true';
  }, [disabled]);

  const onPointerMove = useCallback((e: ReactPointerEvent<T>) => {
    const el = e.currentTarget;
    lastElRef.current = el;
    if (disabled || e.pointerType === 'touch' || prefersReducedMotion(el)) {
      resetTiltElement(el);
      return;
    }
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const px = clamp((e.clientX - rect.left) / rect.width, 0, 1);
    const py = clamp((e.clientY - rect.top) / rect.height, 0, 1);
    const nx = px * 2 - 1;
    const ny = py * 2 - 1;
    el.dataset.tilting = 'true';
    el.style.setProperty('--tilt-rx', `${(-ny * maxDeg).toFixed(2)}deg`);
    el.style.setProperty('--tilt-ry', `${(nx * maxDeg).toFixed(2)}deg`);
    el.style.setProperty('--tilt-gx', `${(px * 100).toFixed(1)}%`);
    el.style.setProperty('--tilt-gy', `${(py * 100).toFixed(1)}%`);
  }, [disabled, maxDeg]);

  const onPointerLeave = useCallback(() => {
    resetTiltElement(getEl());
  }, []);

  const handlers = useMemo(
    () => ({ onPointerEnter, onPointerMove, onPointerLeave }),
    [onPointerEnter, onPointerMove, onPointerLeave],
  );

  const tiltProps = useMemo(
    () => ({
      ...handlers,
      ...(disabled ? { 'data-tilt-disabled': 'true' as const } : {}),
    }),
    [handlers, disabled],
  );

  return { ref, handlers, tiltProps };
}

/* ───── 3. useMagnetic ───── */

export interface UseMagneticOptions {
  /** Max pointer pull in pixels (default 4). */
  maxPx?: number;
  /** Disable magnetic pull. */
  disabled?: boolean;
}

export interface MagneticBindings<T extends HTMLElement = HTMLButtonElement> {
  ref: RefObject<T | null>;
  handlers: {
    onPointerMove: (e: ReactPointerEvent<T>) => void;
    onPointerLeave: () => void;
  };
  /** Spread directly onto the CTA element alongside `className="rh-magnetic"`. */
  magneticProps: {
    onPointerMove: (e: ReactPointerEvent<T>) => void;
    onPointerLeave: () => void;
  };
}

function resetMagneticElement(el: HTMLElement | null) {
  if (!el) return;
  delete el.dataset.magnet;
  el.style.setProperty('--mag-x', '0px');
  el.style.setProperty('--mag-y', '0px');
}

export function useMagnetic<T extends HTMLElement = HTMLButtonElement>(
  options: UseMagneticOptions = {},
): MagneticBindings<T> {
  const { maxPx = 4, disabled = false } = options;
  const ref = useRef<T | null>(null);
  const lastElRef = useRef<T | null>(null);

  const getEl = () => ref.current ?? lastElRef.current;

  useEffect(() => {
    if (disabled) resetMagneticElement(getEl());
  }, [disabled]);

  const onPointerMove = useCallback((e: ReactPointerEvent<T>) => {
    const el = e.currentTarget;
    lastElRef.current = el;
    if (disabled || e.pointerType === 'touch' || prefersReducedMotion(el)) {
      resetMagneticElement(el);
      return;
    }
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const nx = clamp((e.clientX - (rect.left + rect.width / 2)) / (rect.width / 2), -1, 1);
    const ny = clamp((e.clientY - (rect.top + rect.height / 2)) / (rect.height / 2), -1, 1);
    el.dataset.magnet = 'true';
    el.style.setProperty('--mag-x', `${(nx * maxPx).toFixed(2)}px`);
    el.style.setProperty('--mag-y', `${(ny * maxPx).toFixed(2)}px`);
  }, [disabled, maxPx]);

  const onPointerLeave = useCallback(() => {
    resetMagneticElement(getEl());
  }, []);

  const handlers = useMemo(
    () => ({ onPointerMove, onPointerLeave }),
    [onPointerMove, onPointerLeave],
  );

  return { ref, handlers, magneticProps: handlers };
}

/* ───── 4. CopyButton ───── */

export interface CopyButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onClick' | 'children'> {
  /** Text string (or lazy getter) to copy. */
  text: string | (() => string);
  /** Idle label (default `'复制'`). */
  label?: string;
  /** Copied state label (default `'已复制'`). */
  copiedLabel?: string;
  /** Duration in ms before resetting to idle (default `1600`). */
  resetMs?: number;
  /** Compact size variant. */
  size?: 'sm' | 'md';
  /** Callback fired after successful copy. */
  onCopied?: () => void;
}

async function writeClipboardText(value: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // Fallback below for non-secure contexts or restricted clipboard APIs.
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function CopyButton({
  text,
  label = '复制',
  copiedLabel = '已复制',
  resetMs = 1600,
  size = 'md',
  onCopied,
  className,
  disabled,
  type = 'button',
  ...rest
}: CopyButtonProps) {
  const [done, setDone] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const handleCopy = async () => {
    if (disabled) return;
    const value = typeof text === 'function' ? text() : text;
    const ok = await writeClipboardText(value);
    if (!ok) return;
    setDone(true);
    onCopied?.();
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setDone(false);
    }, resetMs);
  };

  const hasLeadingCheck = copiedLabel.trimStart().startsWith('✓');
  const cls = `rh-copy${size === 'sm' ? ' is-sm' : ''}${className ? ` ${className}` : ''}`;

  return (
    <button
      {...rest}
      type={type}
      className={cls}
      disabled={disabled}
      data-done={done ? 'true' : undefined}
      onClick={() => void handleCopy()}
    >
      <span className="rh-copy-ic" aria-hidden="true">
        <svg className="is-clip" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
          <rect x="5.5" y="4.5" width="7.5" height="9" />
          <path d="M10.5 4.5V2.5H3v9h2.5" />
        </svg>
        <svg className="is-check" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="square" strokeLinejoin="miter">
          <path d="M3 8.5L6.5 12L13 4.5" />
        </svg>
      </span>
      <span className="rh-copy-slot" aria-live="polite">
        <span className="is-idle" aria-hidden={done}>{label}</span>
        <span className="is-ok" aria-hidden={!done}>
          {!hasLeadingCheck && <span className="rh-sr">✓ </span>}
          {copiedLabel}
        </span>
      </span>
    </button>
  );
}

/* ───── 5. HoldButton ───── */

export interface HoldButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onClick'> {
  /** Invoked once the hold completes cleanly. */
  onConfirm: () => void | Promise<void>;
  /** Hold duration in ms (default `800`). */
  duration?: number;
  /** Optional label shown while actively holding. */
  holdingLabel?: ReactNode;
  /** Visual variant aligned with `.rh-btn` tones. */
  variant?: 'default' | 'solid' | 'danger' | 'solid-danger';
  children: ReactNode;
}

export function HoldButton({
  onConfirm,
  duration = 800,
  holdingLabel,
  variant = 'default',
  children,
  className,
  style,
  disabled,
  title,
  type = 'button',
  onPointerDown,
  onPointerUp,
  onPointerLeave,
  onPointerCancel,
  onKeyDown,
  onKeyUp,
  onBlur,
  ...rest
}: HoldButtonProps) {
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const [holding, setHolding] = useState(false);
  const [armed, setArmed] = useState(false);
  const [done, setDone] = useState(false);
  const confirmTimerRef = useRef<number | null>(null);
  const armTimerRef = useRef<number | null>(null);
  const doneTimerRef = useRef<number | null>(null);
  const activeRef = useRef(false);
  const onConfirmRef = useRef(onConfirm);
  onConfirmRef.current = onConfirm;

  const clearHoldTimers = useCallback(() => {
    if (confirmTimerRef.current !== null) {
      window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
    if (armTimerRef.current !== null) {
      window.clearTimeout(armTimerRef.current);
      armTimerRef.current = null;
    }
  }, []);

  const cancelHold = useCallback(() => {
    clearHoldTimers();
    activeRef.current = false;
    setHolding(false);
    setArmed(false);
  }, [clearHoldTimers]);

  const startHold = useCallback(() => {
    if (disabled || activeRef.current) return;
    clearHoldTimers();
    activeRef.current = true;
    setDone(false);
    setHolding(true);
    setArmed(false);

    if (!prefersReducedMotion(btnRef.current)) {
      armTimerRef.current = window.setTimeout(() => {
        if (activeRef.current) setArmed(true);
      }, Math.round(duration * 0.55));
    }

    confirmTimerRef.current = window.setTimeout(() => {
      clearHoldTimers();
      activeRef.current = false;
      setHolding(false);
      setArmed(false);
      setDone(true);
      if (doneTimerRef.current !== null) window.clearTimeout(doneTimerRef.current);
      doneTimerRef.current = window.setTimeout(() => {
        doneTimerRef.current = null;
        setDone(false);
      }, 450);
      void onConfirmRef.current();
    }, duration);
  }, [clearHoldTimers, disabled, duration]);

  useEffect(() => {
    if (disabled) cancelHold();
  }, [disabled, cancelHold]);

  useEffect(() => () => {
    clearHoldTimers();
    if (doneTimerRef.current !== null) window.clearTimeout(doneTimerRef.current);
  }, [clearHoldTimers]);

  const handlePointerDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    onPointerDown?.(e);
    if (e.defaultPrevented || disabled) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    startHold();
  };

  const handlePointerUp = (e: ReactPointerEvent<HTMLButtonElement>) => {
    onPointerUp?.(e);
    cancelHold();
  };

  const handlePointerLeave = (e: ReactPointerEvent<HTMLButtonElement>) => {
    onPointerLeave?.(e);
    cancelHold();
  };

  const handlePointerCancel = (e: ReactPointerEvent<HTMLButtonElement>) => {
    onPointerCancel?.(e);
    cancelHold();
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    onKeyDown?.(e);
    if (e.defaultPrevented || disabled) return;
    if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) {
      e.preventDefault();
      startHold();
    }
  };

  const handleKeyUp = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    onKeyUp?.(e);
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      cancelHold();
    }
  };

  const handleBlur = (e: React.FocusEvent<HTMLButtonElement>) => {
    onBlur?.(e);
    cancelHold();
  };

  const variantCls = variant === 'solid'
    ? ' is-solid'
    : variant === 'danger'
      ? ' is-danger'
      : variant === 'solid-danger'
        ? ' is-solid is-danger'
        : '';
  const cls = `rh-hold${variantCls}${className ? ` ${className}` : ''}`;
  const mergedStyle = { '--rh-hold-ms': `${duration}ms`, ...style } as CSSProperties;

  return (
    <button
      {...rest}
      ref={btnRef}
      type={type}
      className={cls}
      style={mergedStyle}
      disabled={disabled}
      title={title ?? '按住确认'}
      data-holding={holding ? 'true' : undefined}
      data-armed={armed ? 'true' : undefined}
      data-done={done ? 'true' : undefined}
      onPointerDown={handlePointerDown}
      onPointerUp={handlePointerUp}
      onPointerLeave={handlePointerLeave}
      onPointerCancel={handlePointerCancel}
      onKeyDown={handleKeyDown}
      onKeyUp={handleKeyUp}
      onBlur={handleBlur}
    >
      <span className="rh-hold-fill" aria-hidden="true" />
      <span className="rh-hold-label">{holding && holdingLabel ? holdingLabel : children}</span>
    </button>
  );
}
