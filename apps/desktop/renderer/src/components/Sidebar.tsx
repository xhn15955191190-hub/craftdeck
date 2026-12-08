import React, { useRef } from 'react';
import { Cube, DownloadSimple, GearSix, GlobeSimple, Headphones, Microphone, MicrophoneSlash, PhoneDisconnect, Play, Plus, Star, Stop } from '@phosphor-icons/react';
import type { LauncherAccountCatalog } from '../../../../../src/desktop/launcherAccountSchemas.js';
import type { InstanceMetadata } from '../../../../../src/launcher/instanceMetadata.js';
import type { LauncherVersionInfo, MinecraftLauncherSnapshot } from '../../../../../src/launcher/launcherSchemas.js';
import type { NavTabId } from '../api/launcherApi.js';
import { loaderLabel } from '../format.js';
import type { VoiceRoomSnapshot } from '../voice/voiceRoomClient.js';
import { useSlidingIndicator, VoiceWaveBars } from './MotionPrimitives.js';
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
  onQuickLaunch,
  voiceSnapshot,
  onOpenVoiceDrawer,
  onToggleVoiceMute,
  onLeaveVoice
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
  voiceSnapshot?: VoiceRoomSnapshot;
  onOpenVoiceDrawer?: () => void;
  onToggleVoiceMute?: () => void;
  onLeaveVoice?: () => void;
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

  const navRef = useRef<HTMLElement>(null);
  const navPill = useSlidingIndicator(navRef, '.cd-nav-item.is-active', `${activeTab}:${enableMultiplayer}:${instanceCount ?? 0}`);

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
        <nav ref={navRef} className="cd-nav" aria-label="主导航">
          {navPill.visible && (
            <span
              aria-hidden="true"
              className={`cd-nav-pill ${navPill.animated ? 'is-animated' : ''}`}
              style={{
                width: `${navPill.width}px`,
                height: `${navPill.height}px`,
                transform: `translate3d(${navPill.x}px, ${navPill.y}px, 0)`
              }}
            />
          )}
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
        {onOpenVoiceDrawer && (
          voiceSnapshot && voiceSnapshot.status !== 'idle' ? (
            <div className="cd-voice-mini" data-testid="sidebar-voice-mini">
              <button
                type="button"
                className="cd-voice-mini-main"
                onClick={onOpenVoiceDrawer}
                title={`语音房 ${voiceSnapshot.roomCode} · 点击展开`}
              >
                <VoiceWaveBars active={voiceSnapshot.speaking} muted={voiceSnapshot.muted} />
                <span style={{ minWidth: 0, flex: 1 }}>
                  <span className="truncate" style={{ display: 'block', fontSize: 12, fontWeight: 600 }}>
                    {voiceSnapshot.roomCode || '语音房'}
                  </span>
                  <span className="muted num" style={{ display: 'block', fontSize: 11 }}>
                    {voiceSnapshot.status === 'connecting' ? '连接中…' : `${voiceSnapshot.peers.length + 1} 人在麦`}
                  </span>
                </span>
              </button>
              {onToggleVoiceMute && (
                <button
                  type="button"
                  className="cd-voice-mini-btn"
                  title={voiceSnapshot.muted ? '取消闭麦' : '闭麦'}
                  aria-label={voiceSnapshot.muted ? '取消闭麦' : '闭麦'}
                  onClick={onToggleVoiceMute}
                >
                  {voiceSnapshot.muted ? <MicrophoneSlash size={14} /> : <Microphone size={14} />}
                </button>
              )}
              {onLeaveVoice && (
                <button
                  type="button"
                  className="cd-voice-mini-btn is-danger"
                  title="退出语音房"
                  aria-label="退出语音房"
                  onClick={onLeaveVoice}
                >
                  <PhoneDisconnect size={14} />
                </button>
              )}
            </div>
          ) : (
            <button
              type="button"
              className="cd-voice-entry"
              data-testid="sidebar-voice-button"
              title="开黑语音"
              aria-label="开黑语音"
              onClick={onOpenVoiceDrawer}
            >
              <Headphones size={15} />
              <span className="truncate">开黑语音</span>
            </button>
          )
        )}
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
