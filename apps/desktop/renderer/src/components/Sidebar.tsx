import React from 'react';
import {
  Cube,
  DownloadSimple,
  GearSix,
  GlobeHemisphereWest,
  Play
} from '@phosphor-icons/react';
import type { LauncherAccountCatalog } from '../../../../../src/desktop/launcherAccountSchemas.js';
import type { NavTabId } from '../api/launcherApi.js';

export function Sidebar({
  activeTab,
  enableMultiplayer,
  onSelectTab,
  accounts,
  fallbackPlayerName,
  onOpenAccountDrawer
}: {
  activeTab: NavTabId;
  enableMultiplayer: boolean;
  onSelectTab: (tab: NavTabId) => void;
  accounts: LauncherAccountCatalog | null;
  fallbackPlayerName: string;
  onOpenAccountDrawer: () => void;
}) {
  const activeAccount = accounts?.activeAccountId
    ? accounts.accounts.find((a) => a.id === accounts.activeAccountId)
    : undefined;
  const displayName = activeAccount?.profile.name || fallbackPlayerName || 'Player';
  const providerLabel =
    activeAccount?.provider === 'microsoft'
      ? '微软正版'
      : activeAccount?.provider === 'authlib'
        ? '外置账号'
        : '离线模式';

  const navItems: Array<{ id: NavTabId; label: string; icon: React.ReactNode }> = [
    { id: 'home', label: '开始', icon: <Play size={16} weight="duotone" /> },
    { id: 'instances', label: '实例', icon: <Cube size={16} weight="duotone" /> },
    { id: 'download', label: '下载', icon: <DownloadSimple size={16} weight="duotone" /> },
    ...(enableMultiplayer
      ? [{ id: 'multiplayer' as const, label: '联机', icon: <GlobeHemisphereWest size={16} weight="duotone" /> }]
      : []),
    { id: 'settings', label: '设置', icon: <GearSix size={16} weight="duotone" /> }
  ];

  return (
    <aside className="cd-sidebar" data-testid="craftdeck-sidebar">
      <nav className="cd-nav" aria-label="主导航">
        {navItems.map((item) => (
          <button
            key={item.id}
            type="button"
            data-testid={`nav-${item.id}`}
            className={`cd-nav-item ${activeTab === item.id ? 'is-active' : ''}`}
            onClick={() => onSelectTab(item.id)}
          >
            {item.icon}
            <span>{item.label}</span>
          </button>
        ))}
      </nav>

      <button
        type="button"
        className="cd-account-pill"
        data-testid="sidebar-account-pill"
        onClick={onOpenAccountDrawer}
      >
        <span className="cd-avatar">{displayName.slice(0, 1).toUpperCase()}</span>
        <div className="cd-account-meta">
          <div className="cd-account-name">{displayName}</div>
          <div className="cd-account-type">{providerLabel}</div>
        </div>
      </button>
    </aside>
  );
}
