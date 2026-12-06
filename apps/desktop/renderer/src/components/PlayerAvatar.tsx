import React, { useEffect, useRef, useState } from 'react';

/**
 * Renders a crisp pixelated 2D Minecraft head avatar (face 8x8 + hat layer 8x8)
 * from a standard 64x64 / 64x32 skin PNG data URL, falling back to a clean initial letter.
 */
export function PlayerAvatar({
  name,
  skinDataUrl,
  size = 30
}: {
  name: string;
  skinDataUrl?: string;
  size?: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [rendered, setRendered] = useState(false);

  useEffect(() => {
    if (!skinDataUrl || typeof window === 'undefined') {
      setRendered(false);
      return;
    }
    let live = true;
    const img = new Image();
    img.onload = () => {
      if (!live) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const scale = Math.max(1, Math.floor(img.width / 64));
      const s = 8 * scale;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.imageSmoothingEnabled = false;
      // Base face layer (8, 8, 8, 8)
      ctx.drawImage(img, 8 * scale, 8 * scale, s, s, 0, 0, canvas.width, canvas.height);
      // Hat overlay layer (40, 8, 8, 8)
      if (img.width >= 48 * scale && img.height >= 16 * scale) {
        ctx.drawImage(img, 40 * scale, 8 * scale, s, s, 0, 0, canvas.width, canvas.height);
      }
      setRendered(true);
    };
    img.onerror = () => {
      if (live) setRendered(false);
    };
    img.src = skinDataUrl;
    return () => { live = false; };
  }, [skinDataUrl]);

  const initial = (name || 'P').slice(0, 1).toUpperCase();

  return (
    <span
      className="cd-avatar"
      style={{ width: size, height: size, overflow: 'hidden', position: 'relative' }}
      aria-hidden="true"
    >
      {skinDataUrl && (
        <canvas
          ref={canvasRef}
          width={size * 2}
          height={size * 2}
          style={{
            width: '100%',
            height: '100%',
            imageRendering: 'pixelated',
            display: rendered ? 'block' : 'none'
          }}
        />
      )}
      {!rendered && initial}
    </span>
  );
}
