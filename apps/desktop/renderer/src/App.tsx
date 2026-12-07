import React, { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { ClassifiedDropFile } from '../../../../src/launcher/smartDropClassifier.js';
import { DownloadCapsule } from './components/DownloadCapsule.js';
import { Sidebar } from './components/Sidebar.js';
import { TitleBar } from './components/TitleBar.js';
import { formatErrorMessage } from './errors.js';
import { useCraftDeck } from './hooks/useCraftDeck.js';
import { useVoiceRoom } from './hooks/useVoiceRoom.js';
import type { SearchKind } from './views/DownloadView.js';
import { HomeView } from './views/HomeView.js';
import type { DetailTab } from './views/InstanceDetailView.js';

const AccountDrawer = lazy(() => import('./components/AccountDrawer.js').then((m) => ({ default: m.AccountDrawer })));
const CommandPalette = lazy(() => import('./components/CommandPalette.js').then((m) => ({ default: m.CommandPalette })));
const LiveLogModal = lazy(() => import('./components/LiveLogModal.js').then((m) => ({ default: m.LiveLogModal })));
const SmartDropModal = lazy(() => import('./components/SmartDropModal.js').then((m) => ({ default: m.SmartDropModal })));
const VoiceRoomDrawer = lazy(() => import('./components/VoiceRoomDrawer.js').then((m) => ({ default: m.VoiceRoomDrawer })));
const DownloadView = lazy(() => import('./views/DownloadView.js').then((m) => ({ default: m.DownloadView })));
const InstancesView = lazy(() => import('./views/InstancesView.js').then((m) => ({ default: m.InstancesView })));
const MultiplayerView = lazy(() => import('./views/MultiplayerView.js').then((m) => ({ default: m.MultiplayerView })));
const SettingsView = lazy(() => import('./views/SettingsView.js').then((m) => ({ default: m.SettingsView })));

export function App() {
  const state = useCraftDeck();
  const [accountDrawerOpen, setAccountDrawerOpen] = useState(false);
  const [voiceDrawerOpen, setVoiceDrawerOpen] = useState(false);
  const [voiceSuggestedCode, setVoiceSuggestedCode] = useState<string | undefined>(undefined);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [liveLogOpen, setLiveLogOpen] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [detailInitialTab, setDetailInitialTab] = useState<DetailTab>('overview');
  const [detailAutoBisect, setDetailAutoBisect] = useState(false);
  const [downloadJump, setDownloadJump] = useState<{ tab: 'game' | 'content'; kind?: SearchKind; seq: number } | null>(null);
  const [globalDragActive, setGlobalDragActive] = useState(false);
  const [droppedItems, setDroppedItems] = useState<ClassifiedDropFile[] | null>(null);
  const dragDepthRef = useRef(0);

  const activeAccount = state.accounts?.activeAccountId
    ? state.accounts.accounts.find((a) => a.id === state.accounts?.activeAccountId)
    : undefined;
  const activeDisplayName = activeAccount?.profile.name || state.settings?.playerName || 'Player';
  const voice = useVoiceRoom({
    api: state.api,
    settings: state.settings,
    displayName: activeDisplayName,
    meterActive: voiceDrawerOpen,
    onNotify: state.showToast
  });

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    const hasFiles = (e: DragEvent) => Boolean(e.dataTransfer?.types?.includes('Files'));
    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setGlobalDragActive(true);
    };
    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
    };
    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setGlobalDragActive(false);
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current = 0;
      setGlobalDragActive(false);
      if (!state.api.launcher.classifyDropFiles) return;
      const files = Array.from(e.dataTransfer?.files ?? []);
      const filePaths = files
        .map((f) => state.api.getPathForFile?.(f) || (f as File & { path?: string }).path || '')
        .filter(Boolean);
      if (!filePaths.length) {
        state.showToast('未能读取拖入文件的本地路径，请使用按钮选择文件');
        return;
      }
      void state.api.launcher
        .classifyDropFiles({ filePaths })
        .then((classified) => {
          if (classified.length > 0) setDroppedItems(classified);
        })
        .catch((error) => state.showToast(formatErrorMessage(error, '识别拖入文件失败')));
    };
    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [state.api, state.showToast]);

  if (!state.ready || !state.settings) {
    return (
      <div className="cd-app">
        <TitleBar api={state.api} />
        <main className="cd-sheet">
          <div className="cd-loading" role="status">正在读取游戏目录…</div>
        </main>
      </div>
    );
  }

  const settings = state.settings;
  const enableMultiplayer = settings.enableMultiplayer === true;

  async function pickRoot() {
    const dir = await state.api.dialogs.selectDirectory();
    if (!dir) return;
    await state.updateSettings({ minecraftRoot: dir });
    state.showToast('游戏目录已更新');
  }

  async function launchOrStopInstance(versionId?: string) {
    if (launching) return;
    setLaunching(true);
    try {
      if (state.launchStatus.status === 'running') {
        await state.api.launcher.stop();
        state.showToast('已请求结束游戏进程');
        await state.refresh();
        return;
      }
      const targetId = versionId || settings.selectedVersionId || state.instances[0]?.versionId;
      if (!targetId) return;
      const label = state.metadata[targetId]?.displayName?.trim() || targetId;
      const res = await state.api.launcher.start({
        minecraftRoot: settings.minecraftRoot,
        javaPath: settings.javaPath,
        versionId: targetId
      });
      state.showToast(res.started ? `正在启动 ${label}` : res.reason || '未能启动，请检查 Java 与游戏文件');
      await state.refresh();
    } catch (error) {
      state.showToast(formatErrorMessage(error, '启动失败'));
    } finally {
      setLaunching(false);
    }
  }

  return (
    <div className="cd-app" data-testid="craftdeck-app">
      <TitleBar
        api={state.api}
        minecraftRoot={settings.minecraftRoot}
        onPickRoot={() => void pickRoot()}
        onOpenCommandPalette={() => setPaletteOpen(true)}
        updateVersion={state.updateInfo?.hasUpdate ? state.updateInfo.latestVersion : undefined}
        onOpenUpdate={() => {
          state.setTab('settings');
          if (state.api.updater?.download && state.updateDownload.status !== 'downloading' && state.updateDownload.status !== 'ready') {
            void state.downloadUpdate();
          }
        }}
        task={
          <DownloadCapsule
            api={state.api}
            gameInstall={state.gameInstall}
            contentInstall={state.contentInstall}
            queuedContentCount={state.queuedContentInstalls.length}
            activeContentLabel={state.activeContentQueueItem?.title}
            packInstall={state.packInstall}
            repairInstall={state.repairInstall}
            onRetryGame={(id) => void state.retryGameInstall(id)}
            onRetryContent={(id) => void state.retryContentInstall(id)}
            onRetryPack={(id) => void state.retryPackInstall(id)}
            onRetryRepair={(id) => void state.retryRepairInstall(id)}
            onCancelContentQueue={state.clearContentQueue}
            onDismissFailed={state.dismissFailedTasks}
          />
        }
      />
      <Sidebar
        activeTab={state.tab}
        enableMultiplayer={enableMultiplayer}
        onSelectTab={(next) => {
          state.setSelectedDetailId(null);
          setDetailInitialTab('overview');
          state.setTab(next);
        }}
        accounts={state.accounts}
        activeSkinDataUrl={state.activeSkinDataUrl}
        fallbackPlayerName={settings.playerName}
        onOpenAccountDrawer={() => setAccountDrawerOpen(true)}
        instanceCount={state.instances.length}
        instances={state.instances}
        metadata={state.metadata}
        covers={state.instanceCovers}
        selectedVersionId={settings.selectedVersionId}
        launchStatus={state.launchStatus}
        launching={launching}
        onQuickSelectInstance={(versionId) => {
          void state.updateSettings({ selectedVersionId: versionId });
          if (state.tab === 'instances' && state.selectedDetailId) {
            state.setSelectedDetailId(versionId);
          }
        }}
        onQuickLaunch={() => void launchOrStopInstance()}
        voiceSnapshot={voice.snapshot}
        onOpenVoiceDrawer={() => {
          setVoiceSuggestedCode(state.multiplayer?.inviteCode || undefined);
          setVoiceDrawerOpen(true);
        }}
        onToggleVoiceMute={voice.toggleMute}
        onLeaveVoice={() => void voice.leaveRoom()}
      />
      <main className="cd-sheet">
        {state.tab === 'home' && (
          <HomeView
            api={state.api}
            settings={settings}
            instances={state.instances}
            launchStatus={state.launchStatus}
            healthCheck={state.healthCheck}
            accounts={state.accounts}
            javaRuntimes={state.javaRuntimes}
            metadata={state.metadata}
            covers={state.instanceCovers}
            onSelectInstance={async (versionId) => {
              await state.updateSettings({ selectedVersionId: versionId });
            }}
            onNavigate={state.setTab}
            onOpenInstanceDetail={(id, initialTab = 'overview', autoBisect = false) => {
              setDetailInitialTab(initialTab);
              setDetailAutoBisect(autoBisect);
              state.setSelectedDetailId(id);
              state.setTab('instances');
            }}
            onPickRoot={() => void pickRoot()}
            onSelectRootPath={async (dir) => {
              await state.updateSettings({ minecraftRoot: dir });
              state.showToast('游戏目录已更新');
            }}
            onOpenAccountDrawer={() => setAccountDrawerOpen(true)}
            onOpenLiveLogs={() => setLiveLogOpen(true)}
            onNotify={state.showToast}
            onRefresh={state.refresh}
          />
        )}

        <Suspense fallback={<div className="cd-loading" role="status">正在加载视图…</div>}>
          {state.tab === 'instances' && (
            <InstancesView
              api={state.api}
              settings={settings}
              instances={state.instances}
              metadata={state.metadata}
              covers={state.instanceCovers}
              onCoverChanged={state.refreshCovers}
              javaRuntimes={state.javaRuntimes}
              detailId={state.selectedDetailId}
              detailInitialTab={detailInitialTab}
              detailAutoBisect={detailAutoBisect}
              onConsumeAutoBisect={() => setDetailAutoBisect(false)}
              onEnqueueContentInstall={state.enqueueContentInstall}
              onSelectDetailId={(id) => {
                setDetailInitialTab('overview');
                setDetailAutoBisect(false);
                state.setSelectedDetailId(id);
              }}
              onActivateInstance={async (versionId) => {
                await state.updateSettings({ selectedVersionId: versionId });
                state.showToast(`当前实例已切换为 ${state.metadata[versionId]?.displayName?.trim() || versionId}`);
              }}
              onLaunchInstance={(versionId) => void launchOrStopInstance(versionId)}
              launchStatus={state.launchStatus}
              launching={launching}
              onContentInstallStarted={(snap) => state.setContentInstall(snap)}
              onPackInstallStarted={(snap) => state.setPackInstall(snap)}
              onOpenLiveLogs={() => setLiveLogOpen(true)}
              onNavigate={state.setTab}
              onRefresh={state.refresh}
              onNotify={state.showToast}
            />
          )}

          {state.tab === 'download' && (
            <DownloadView
              key={downloadJump ? `jump-${downloadJump.seq}` : 'download'}
              api={state.api}
              settings={settings}
              instances={state.instances}
              metadata={state.metadata}
              contentInstallStatus={state.contentInstall?.status}
              contentCompletedSeq={state.contentCompletedSeq}
              queuedContentItems={state.queuedContentInstalls}
              activeContentQueueItem={state.activeContentQueueItem}
              onEnqueueContentInstall={state.enqueueContentInstall}
              onOpenInstanceContent={(versionId) => {
                setDetailInitialTab('content');
                state.setSelectedDetailId(versionId);
                state.setTab('instances');
              }}
              initialTab={downloadJump?.tab}
              initialKind={downloadJump?.kind}
              onGameInstallStarted={(snap) => state.setGameInstall(snap)}
              onContentInstallStarted={(snap) => state.setContentInstall(snap)}
              onPackInstallStarted={(snap) => state.setPackInstall(snap)}
              onNotify={state.showToast}
            />
          )}

          {state.tab === 'multiplayer' && enableMultiplayer && (
            <MultiplayerView
              api={state.api}
              settings={settings}
              snapshot={state.multiplayer}
              serverAddress={state.serverAddress}
              voiceSnapshot={voice.snapshot}
              onOpenVoiceDrawer={(suggested) => {
                setVoiceSuggestedCode(suggested || state.multiplayer?.inviteCode || undefined);
                setVoiceDrawerOpen(true);
              }}
              onNotify={state.showToast}
              onRefresh={state.refresh}
            />
          )}

          {state.tab === 'settings' && (
            <SettingsView
              api={state.api}
              settings={settings}
              javaRuntimes={state.javaRuntimes}
              accounts={state.accounts}
              updateInfo={state.updateInfo}
              updateDownload={state.updateDownload}
              onCheckUpdates={() => state.checkForUpdates(false)}
              onDownloadUpdate={state.downloadUpdate}
              onCancelUpdateDownload={state.cancelUpdateDownload}
              onInstallUpdate={state.installDownloadedUpdate}
              onUpdateSettings={state.updateSettings}
              onOpenAccountDrawer={() => setAccountDrawerOpen(true)}
              onRefresh={state.refresh}
              onNotify={state.showToast}
            />
          )}
        </Suspense>
      </main>

      <Suspense fallback={null}>
        {accountDrawerOpen && (
          <AccountDrawer
            open={accountDrawerOpen}
            onClose={() => setAccountDrawerOpen(false)}
            onOpenSettings={() => state.setTab('settings')}
            api={state.api}
            accounts={state.accounts}
            activeSkinDataUrl={state.activeSkinDataUrl}
            minecraftRoot={settings.minecraftRoot}
            selectedVersionId={settings.selectedVersionId}
            onSkinChanged={() => state.refreshSkin()}
            onChanged={state.refresh}
            onNotify={state.showToast}
          />
        )}

        {liveLogOpen && (
          <LiveLogModal
            open={liveLogOpen}
            onClose={() => setLiveLogOpen(false)}
            api={state.api}
            launchStatus={state.launchStatus}
            onNotify={state.showToast}
          />
        )}

        {paletteOpen && (
          <CommandPalette
            open={paletteOpen}
            onClose={() => setPaletteOpen(false)}
            instances={state.instances}
            metadata={state.metadata}
            selectedVersionId={settings.selectedVersionId}
            launchStatus={state.launchStatus}
            onSelectInstance={(versionId) => {
              void state.updateSettings({ selectedVersionId: versionId });
              state.showToast(`已切换当前实例：${state.metadata[versionId]?.displayName?.trim() || versionId}`);
            }}
            onOpenInstanceDetail={(versionId) => {
              setDetailInitialTab('overview');
              state.setSelectedDetailId(versionId);
              state.setTab('instances');
            }}
            onLaunchOrStop={() => void launchOrStopInstance()}
            onOpenLiveLogs={() => setLiveLogOpen(true)}
            onOpenGameDir={() => {
              const targetId = settings.selectedVersionId || state.instances[0]?.versionId;
              if (!targetId) return;
              void state.api.launcher
                .openInstanceGameDirectory({ minecraftRoot: settings.minecraftRoot, versionId: targetId })
                .then((err) => { if (err) state.showToast(err); })
                .catch((error) => state.showToast(formatErrorMessage(error, '无法打开游戏目录')));
            }}
            onNavigate={(tab) => {
              state.setSelectedDetailId(null);
              state.setTab(tab);
            }}
            onJumpDownload={(tab, kind) => {
              setDownloadJump((prev) => ({ tab, kind, seq: (prev?.seq ?? 0) + 1 }));
              state.setSelectedDetailId(null);
              state.setTab('download');
            }}
            onOpenAccountDrawer={() => setAccountDrawerOpen(true)}
          />
        )}
        {voiceDrawerOpen && (
          <VoiceRoomDrawer
            open={voiceDrawerOpen}
            onClose={() => setVoiceDrawerOpen(false)}
            displayName={activeDisplayName}
            settings={settings}
            suggestedInviteCode={voiceSuggestedCode}
            snapshot={voice.snapshot}
            hotkeyEnabled={voice.hotkeyEnabled}
            onToggleHotkey={voice.setHotkeyEnabled}
            overlayEnabled={voice.overlayEnabled}
            onToggleOverlay={voice.setOverlayEnabled}
            inputDeviceId={voice.inputDeviceId}
            onChangeInputDevice={voice.setInputDeviceId}
            outputDeviceId={voice.outputDeviceId}
            onChangeOutputDevice={voice.setOutputDeviceId}
            onJoin={voice.joinRoom}
            onLeave={voice.leaveRoom}
            onToggleMute={voice.toggleMute}
            onToggleDeafen={voice.toggleDeafen}
            onSetVadThreshold={voice.setVadThreshold}
            onSetTalkMode={voice.setTalkMode}
            onSetPttPressed={voice.setPttPressed}
            onSetChimeEnabled={voice.setChimeEnabled}
            onSetMicLoopback={voice.setMicLoopback}
            onSetPeerVolume={voice.setPeerVolume}
            onSetPeerLocalMuted={voice.setPeerLocalMuted}
            onUpdateSettings={state.updateSettings}
            onNotify={state.showToast}
          />
        )}

        {droppedItems && (
          <SmartDropModal
            key={droppedItems.map((i) => i.filePath).join('|')}
            api={state.api}
            settings={settings}
            instances={state.instances}
            metadata={state.metadata}
            accounts={state.accounts}
            items={droppedItems}
            onClose={() => setDroppedItems(null)}
            onPackInstallStarted={(snap) => state.setPackInstall(snap)}
            onSkinChanged={() => state.refreshSkin()}
            onCoverChanged={() => state.refreshCovers()}
            onRefresh={state.refresh}
            onNotify={state.showToast}
          />
        )}
      </Suspense>

      {globalDragActive && (
        <div className="cd-drop-overlay" aria-hidden="true">
          <div className="cd-drop-overlay-box">
            <strong style={{ fontSize: 16 }}>松开文件即可智能识别并安装</strong>
            <span className="muted" style={{ fontSize: 13 }}>
              支持整合包 (.mrpack / .zip)、模组 (.jar)、地图存档、光影/材质/数据包、皮肤/封面图片与配置备份
            </span>
          </div>
        </div>
      )}

      {state.toast && (
        <div className="cd-toast" role="status" data-testid="craftdeck-toast">
          {state.toast}
        </div>
      )}
    </div>
  );
}
