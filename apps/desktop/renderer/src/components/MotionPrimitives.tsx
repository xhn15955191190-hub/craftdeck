import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

export type SlidingBox = {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
  animated: boolean;
};

/**
 * Tracks the active child element inside a relatively positioned container and returns
 * GPU-friendly transform coordinates so pills and tab underlines physically glide
 * between items with spring easing (zero jump on initial mount).
 */
export function useSlidingIndicator(
  containerRef: React.RefObject<HTMLElement | null>,
  activeSelector: string,
  depsKey: string | number
): SlidingBox {
  const [box, setBox] = useState<SlidingBox>({
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    visible: false,
    animated: false
  });
  const hasMeasuredRef = useRef(false);

  const measure = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const active = container.querySelector<HTMLElement>(activeSelector);
    if (!active) {
      setBox((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      return;
    }
    const nextX = active.offsetLeft;
    const nextY = active.offsetTop;
    const nextW = active.offsetWidth;
    const nextH = active.offsetHeight;
    if (nextW <= 0 || nextH <= 0) return;
    const shouldAnimate = hasMeasuredRef.current;
    hasMeasuredRef.current = true;
    setBox((prev) => {
      if (
        prev.visible &&
        prev.x === nextX &&
        prev.y === nextY &&
        prev.width === nextW &&
        prev.height === nextH &&
        prev.animated === shouldAnimate
      ) {
        return prev;
      }
      return {
        x: nextX,
        y: nextY,
        width: nextW,
        height: nextH,
        visible: true,
        animated: shouldAnimate
      };
    });
  }, [containerRef, activeSelector]);

  useLayoutEffect(() => {
    measure();
  }, [measure, depsKey]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const raf = requestAnimationFrame(measure);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(measure);
      ro.observe(container);
    }
    window.addEventListener('resize', measure);
    return () => {
      cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [containerRef, measure]);

  return box;
}

/**
 * Subtle Raycast / Linear cursor spotlight for hero surfaces & interactive cards.
 * Uses rAF throttling and writes CSS custom properties directly to the DOM element
 * so pointer movement stays 120fps with zero React re-renders.
 */
export function useSpotlight() {
  const rafRef = useRef<number>(0);

  useEffect(() => () => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
  }, []);

  const onPointerMove = useCallback((e: React.PointerEvent<HTMLElement>) => {
    const el = e.currentTarget;
    const clientX = e.clientX;
    const clientY = e.clientY;
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => {
      const rect = el.getBoundingClientRect();
      el.style.setProperty('--mx', `${Math.round(clientX - rect.left)}px`);
      el.style.setProperty('--my', `${Math.round(clientY - rect.top)}px`);
    });
  }, []);

  return { onPointerMove };
}

/** Minimal 4-bar equalizer waveform for active voice room speaking feedback. */
export function VoiceWaveBars({ active, muted }: { active: boolean; muted?: boolean }) {
  return (
    <span
      className={`cd-wave ${active && !muted ? 'is-speaking' : ''} ${muted ? 'is-muted' : ''}`}
      aria-hidden="true"
    >
      <span />
      <span />
      <span />
      <span />
    </span>
  );
}
