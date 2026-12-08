import React, { useEffect, useState, type ReactNode } from 'react';
import { CopySimple, FolderSimple, MagnifyingGlass, Minus, Square, X } from '@phosphor-icons/react';
import type { CraftDeckApi } from '../api/launcherApi.js';
import { shortPath } from '../format.js';
import { BrandMark } from './BrandMark.js';

/** Top bar of the paper-ink shell: brand mark, centered Spotlight command bar, directory scope, running task & window controls. */
export function TitleBar({
  api,
  minecraftRoot,
  onPickRoot,
  onOpenCommandPalette,
  updateVersion,
  onOpenUpdate,
  task
}: {
  api: CraftDeckApi;
  minecraftRoot?: string;
  onPickRoot?: () => void;
  onOpenCommandPalette?: () => void;
  updateVersion?: string;
  onOpenUpdate?: () => void;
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
        <BrandMark size={20} />
        <span className="cd-brand-name">CraftDeck</span>
      </div>

      <div className="cd-topbar-center">
        {onOpenCommandPalette && (
          <button
            type="button"
            className="cd-spotlight-bar"
            title="打开快捷命令面板 (Ctrl+K)"
            aria-label="打开快捷命令面板"
            onClick={onOpenCommandPalette}
          >
            <MagnifyingGlass size={14} />
            <span className="truncate">搜索实例、模组下载或快捷操作…</span>
            <kbd className="cd-kbd">Ctrl K</kbd>
          </button>
        )}
      </div>

      <div className="cd-topbar-right">
        {task}
        {updateVersion && onOpenUpdate && (
          <button
            type="button"
            className="cd-update-chip"
            title={`发现新版本 v${updateVersion}，点击查看更新`}
            onClick={onOpenUpdate}
          >
            <span className="cd-dot cd-dot--accent cd-dot--pulse" aria-hidden="true" />
            <span>新版 v{updateVersion}</span>
          </button>
        )}
        {minecraftRoot && (
          <button
            type="button"
            className="cd-scope-button"
            title={`游戏目录：${minecraftRoot}`}
            onClick={onPickRoot}
          >
            <FolderSimple size={14} />
            <span className="truncate">{shortPath(minecraftRoot, 2)}</span>
          </button>
        )}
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
