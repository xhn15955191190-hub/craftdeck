import React, { useEffect, useState } from 'react';
import { Minus, Square, X } from '@phosphor-icons/react';
import type { CraftDeckApi } from '../api/launcherApi.js';

export function TitleBar({ api }: { api: CraftDeckApi }) {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    void api.windowControls.isMaximized().then(setMaximized).catch(() => undefined);
  }, [api]);

  return (
    <header className="cd-titlebar" data-testid="craftdeck-titlebar">
      <div className="cd-titlebar-brand">
        <span className="cd-brand-mark">C</span>
        <span>CraftDeck</span>
      </div>
      <div className="cd-window-controls">
        <button
          type="button"
          className="cd-win-btn"
          aria-label="最小化"
          onClick={() => void api.windowControls.minimize()}
        >
          <Minus size={14} weight="bold" />
        </button>
        <button
          type="button"
          className="cd-win-btn"
          aria-label={maximized ? '还原窗口' : '最大化'}
          onClick={() =>
            void api.windowControls.toggleMaximize().then((next) => setMaximized(next)).catch(() => undefined)
          }
        >
          <Square size={12} weight="bold" />
        </button>
        <button
          type="button"
          className="cd-win-btn cd-win-btn--close"
          aria-label="关闭"
          onClick={() => void api.windowControls.close()}
        >
          <X size={14} weight="bold" />
        </button>
      </div>
    </header>
  );
}
