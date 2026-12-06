import React from 'react';
import { Cube, DownloadSimple, GearSix, GlobeSimple, Play, Plus, Star, Stop } from '@phosphor-icons/react';
import type { LauncherAccountCatalog } from '../../../../../src/desktop/launcherAccountSchemas.js';
import type { InstanceMetadata } from '../../../../../src/launcher/instanceMetadata.js';
import type { LauncherVersionInfo, MinecraftLauncherSnapshot } from '../../../../../src/launcher/launcherSchemas.js';
import type { NavTabId } from '../api/launcherApi.js';
import { loaderLabel } from '../format.js';
import { PlayerAvatar } from './PlayerAvatar.js';

const PROVIDER_LABELS = { offline: '离线账号', microsoft: '微软账号', authlib: '外置登录' } as const;

export function Sidebar({
  activeTab,
  enableMultiplayer,
  onSelectTab,
  accounts,
  activeSkinDataUrl,
  fallbackPlayerName,
  onOpenAccountDrawer,
  instanceCount,
  instances = [],
  metadata = {},
  covers = {},
  selectedVersionId,
  launchStatus,
  launching = false,
  onQuickSelectInstance,
  onQuickLaunch
}: {
  activeTab: NavTabId;
  enableMultiplayer: boolean;
  onSelectTab: (tab: NavTabId) => void;
  accounts: LauncherAccountCatalog | null;
  activeSkinDataUrl?: string;
  fallbackPlayerName: string;
  onOpenAccountDrawer: () => void;
  instanceCount?: number;
  instances?: LauncherVersionInfo[];
  metadata?: Record<string, InstanceMetadata>;
  covers?: Record<string, string>;
  selectedVersionId?: string;
  launchStatus?: MinecraftLauncherSnapshot;
  launching?: boolean;
  onQuickSelectInstance?: (versionId: string) => void;
  onQuickLaunch?: () => void;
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
    ...(enableMultiplayer ? [{ id: 'multiplayer' as const, label: '联机', icon: <GlobeSimple size={16} /> }] : []),
    { id: 'settings', label: '设置', icon: <GearSix size={16} /> }
  ];

  const recentInstances = [...instances]
    .sort((a, b) => {
      const favDiff = Number(Boolean(metadata[b.versionId]?.favorite)) - Number(Boolean(metadata[a.versionId]?.favorite));
      if (favDiff !== 0) return favDiff;
      if (a.versionId === selectedVersionId) return -1;
      if (b.versionId === selectedVersionId) return 1;
      return (metadata[b.versionId]?.lastPlayedAt ?? '').localeCompare(metadata[a.versionId]?.lastPlayedAt ?? '');
    })
    .slice(0, 6);

  const selectedInst = instances.find((i) => i.versionId === selectedVersionId) ?? instances[0];
  const selectedName = selectedInst
    ? (metadata[selectedInst.versionId]?.displayName?.trim() || selectedInst.versionName || selectedInst.versionId)
    : '';
  const isRunning = launchStatus?.status === 'running';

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
      <div className="cd-sidebar-top">
        <nav className="cd-nav" aria-label="主导航">
          {items.map(navButton)}
        </nav>

        {recentInstances.length > 0 && (
          <div className="cd-side-section" aria-label="快捷实例">
            <div className="cd-side-head">
              <span>我的实例</span>
              <button
                type="button"
                className="cd-side-add"
                title="新建实例"
                aria-label="新建实例"
                onClick={() => onSelectTab('download')}
              >
                <Plus size={13} />
              </button>
            </div>
            <div className="cd-side-instances">
              {recentInstances.map((inst) => {
                const isSelected = inst.versionId === selectedVersionId;
                const isFav = Boolean(metadata[inst.versionId]?.favorite);
                const name = metadata[inst.versionId]?.displayName?.trim() || inst.versionName || inst.versionId;
                return (
                  <button
                    key={inst.versionId}
                    type="button"
                    className={`cd-side-inst ${isSelected ? 'is-selected' : ''}`}
                    title={`${name} · ${loaderLabel(inst.loaderType)} ${inst.minecraftVersion}`}
                    onClick={() => onQuickSelectInstance?.(inst.versionId)}
                  >
                    {covers[inst.versionId] ? (
                      <img src={covers[inst.versionId]} alt="" className="cd-cover-avatar cd-cover-avatar--xs" />
                    ) : (
                      <span className={`cd-dot ${isSelected ? 'cd-dot--accent' : inst.missing.length > 0 ? 'cd-dot--negative' : ''}`} />
                    )}
                    <span style={{ minWidth: 0, flex: 1 }}>
                      <span className="cd-side-inst-name truncate" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                        <span className="truncate">{name}</span>
                        {isFav && <Star size={11} weight="fill" style={{ flex: 'none', color: 'var(--accent)' }} aria-label="已星标" />}
                      </span>
                      <span className="cd-side-inst-meta truncate num">
                        {loaderLabel(inst.loaderType)} · {inst.minecraftVersion}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      <div className="cd-sidebar-foot">
        {selectedInst && activeTab !== 'home' && onQuickLaunch && (
          <button
            type="button"
            className={`cd-side-launch ${isRunning ? 'is-running' : ''}`}
            disabled={launching}
            onClick={onQuickLaunch}
            title={isRunning ? '结束运行中的游戏' : `启动 ${selectedName}`}
          >
            {isRunning ? <Stop size={14} weight="fill" /> : <Play size={14} weight="fill" />}
            <span className="truncate">{isRunning ? '结束游戏' : launching ? '正在启动…' : `启动 ${selectedName}`}</span>
          </button>
        )}
        <button
          type="button"
          className="cd-user"
          data-testid="sidebar-account-pill"
          aria-label={`当前账号 ${displayName}，点击切换`}
          onClick={onOpenAccountDrawer}
        >
          <PlayerAvatar name={displayName} skinDataUrl={activeSkinDataUrl} size={30} />
          <span className="cd-user-info" style={{ minWidth: 0 }}>
            <span className="cd-user-name truncate">{displayName}</span>
            <span className="cd-user-meta">{providerLabel}</span>
          </span>
        </button>
      </div>
    </aside>
  );
}
