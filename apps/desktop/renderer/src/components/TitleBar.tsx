import React, { useEffect, useState, type ReactNode } from 'react';
import { CopySimple, FolderSimple, Minus, Square, X } from '@phosphor-icons/react';
import type { CraftDeckApi } from '../api/launcherApi.js';
import { shortPath } from '../format.js';
import { BrandMark } from './BrandMark.js';

/** Top bar of the tinted frame: product, scope (the game directory), running task, window controls. */
export function TitleBar({
  api,
  minecraftRoot,
  onPickRoot,
  task
}: {
  api: CraftDeckApi;
  minecraftRoot?: string;
  onPickRoot?: () => void;
  task?: ReactNode;
}) {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    void api.windowControls.isMaximized().then(setMaximized).catch(() => undefined);
    const off = api.windowControls.onMaximizedChange?.(setMaximized);
    return () => off?.();
  }, [api]);

  return (
    <header className="cd-topbar" data-testid="craftdeck-titlebar">
      <div className="cd-brand">
        <BrandMark />
        <span>CraftDeck</span>
      </div>
      <div className="cd-scope">
        {minecraftRoot && (
          <button
            type="button"
            className="cd-scope-button"
            title={`游戏目录：${minecraftRoot}`}
            onClick={onPickRoot}
          >
            <FolderSimple size={15} />
            <span className="truncate">{shortPath(minecraftRoot, 2)}</span>
          </button>
        )}
      </div>
      <div className="cd-topbar-right">
        {task}
        <div className="cd-window-controls">
          <button type="button" className="cd-win-btn" aria-label="最小化" onClick={() => void api.windowControls.minimize()}>
            <Minus size={14} />
          </button>
          <button
            type="button"
            className="cd-win-btn"
            aria-label={maximized ? '还原窗口' : '最大化'}
            onClick={() => void api.windowControls.toggleMaximize().then(setMaximized).catch(() => undefined)}
          >
            {maximized ? <CopySimple size={13} /> : <Square size={12} />}
          </button>
          <button type="button" className="cd-win-btn cd-win-btn--close" aria-label="关闭" onClick={() => void api.windowControls.close()}>
            <X size={14} />
          </button>
        </div>
      </div>
    </header>
  );
}
