import React from 'react';
import { Cube, DownloadSimple, GearSix, GlobeSimple, Play } from '@phosphor-icons/react';
import type { LauncherAccountCatalog } from '../../../../../src/desktop/launcherAccountSchemas.js';
import type { NavTabId } from '../api/launcherApi.js';

const PROVIDER_LABELS = { offline: '离线账号', microsoft: '微软账号', authlib: '外置登录' } as const;

export function Sidebar({
  activeTab,
  enableMultiplayer,
  onSelectTab,
  accounts,
  fallbackPlayerName,
  onOpenAccountDrawer,
  instanceCount
}: {
  activeTab: NavTabId;
  enableMultiplayer: boolean;
  onSelectTab: (tab: NavTabId) => void;
  accounts: LauncherAccountCatalog | null;
  fallbackPlayerName: string;
  onOpenAccountDrawer: () => void;
  instanceCount?: number;
}) {
  const active = accounts?.activeAccountId
    ? accounts.accounts.find((account) => account.id === accounts.activeAccountId)
    : undefined;
  const displayName = active?.profile.name || fallbackPlayerName || 'Player';
  const providerLabel = active ? PROVIDER_LABELS[active.provider] : '离线账号';

  const items: Array<{ id: NavTabId; label: string; icon: React.ReactNode; count?: number }> = [
    { id: 'home', label: '开始', icon: <Play size={16} /> },
    { id: 'instances', label: '实例', icon: <Cube size={16} />, count: instanceCount },
    { id: 'download', label: '下载', icon: <DownloadSimple size={16} /> },
    ...(enableMultiplayer ? [{ id: 'multiplayer' as const, label: '联机', icon: <GlobeSimple size={16} /> }] : [])
  ];

  const navButton = (item: { id: NavTabId; label: string; icon: React.ReactNode; count?: number }) => (
    <button
      key={item.id}
      type="button"
      data-testid={`nav-${item.id}`}
      aria-current={activeTab === item.id ? 'page' : undefined}
      className={`cd-nav-item ${activeTab === item.id ? 'is-active' : ''}`}
      onClick={() => onSelectTab(item.id)}
    >
      {item.icon}
      <span>{item.label}</span>
      {item.count !== undefined && <span className="cd-nav-count num">{item.count}</span>}
    </button>
  );

  return (
    <aside className="cd-sidebar" data-testid="craftdeck-sidebar">
      <nav className="cd-nav" aria-label="主导航">
        {items.map(navButton)}
      </nav>
      <div className="cd-sidebar-foot">
        <nav className="cd-nav" aria-label="设置">
          {navButton({ id: 'settings', label: '设置', icon: <GearSix size={16} /> })}
        </nav>
        <button
          type="button"
          className="cd-user"
          data-testid="sidebar-account-pill"
          aria-label={`当前账号 ${displayName}，点击切换`}
          onClick={onOpenAccountDrawer}
        >
          <span className="cd-avatar">{displayName.slice(0, 1).toUpperCase()}</span>
          <span style={{ minWidth: 0 }}>
            <span className="cd-user-name truncate" style={{ display: 'block' }}>{displayName}</span>
            <span className="cd-user-meta" style={{ display: 'block' }}>{providerLabel}</span>
          </span>
        </button>
      </div>
    </aside>
  );
}
