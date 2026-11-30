import React from 'react';

/** CraftDeck mark: one isometric block, top face in cobalt, sides as outline. */
export function BrandMark({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M12 2.6 20.4 7.3 12 12 3.6 7.3Z" fill="var(--accent)" />
      <path
        d="M3.6 7.3V16.7L12 21.4V12M20.4 7.3V16.7L12 21.4"
        fill="none"
        stroke="var(--text)"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
      <path d="M12 2.6 20.4 7.3 12 12 3.6 7.3Z" fill="none" stroke="var(--text)" strokeWidth="1.6" strokeLinejoin="round" />
    </svg>
  );
}
