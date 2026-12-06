import React, { useEffect, useState } from 'react';
import { AccountDrawer } from './components/AccountDrawer.js';
import { CommandPalette } from './components/CommandPalette.js';
import { DownloadCapsule } from './components/DownloadCapsule.js';
import { LiveLogModal } from './components/LiveLogModal.js';
import { Sidebar } from './components/Sidebar.js';
import { TitleBar } from './components/TitleBar.js';
import { formatErrorMessage } from './errors.js';
import { useCraftDeck } from './hooks/useCraftDeck.js';
import { DownloadView, type SearchKind } from './views/DownloadView.js';
import { HomeView } from './views/HomeView.js';
import type { DetailTab } from './views/InstanceDetailView.js';
import { InstancesView } from './views/InstancesView.js';
import { MultiplayerView } from './views/MultiplayerView.js';
import { SettingsView } from './views/SettingsView.js';

export function App() {
  const state = useCraftDeck();
  const [accountDrawerOpen, setAccountDrawerOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [liveLogOpen, setLiveLogOpen] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [detailInitialTab, setDetailInitialTab] = useState<DetailTab>('overview');
  const [downloadJump, setDownloadJump] = useState<{ tab: 'game' | 'content'; kind?: SearchKind; seq: number } | null>(null);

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
          if (state.updateInfo?.downloadUrl) {
            void state.api.openExternalHttps(state.updateInfo.downloadUrl);
          } else {
            state.setTab('settings');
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
            onSelectInstance={async (versionId) => {
              await state.updateSettings({ selectedVersionId: versionId });
            }}
            onNavigate={state.setTab}
            onOpenInstanceDetail={(id, initialTab = 'overview') => {
              setDetailInitialTab(initialTab);
              state.setSelectedDetailId(id);
              state.setTab('instances');
            }}
            onPickRoot={() => void pickRoot()}
            onOpenAccountDrawer={() => setAccountDrawerOpen(true)}
            onOpenLiveLogs={() => setLiveLogOpen(true)}
            onNotify={state.showToast}
            onRefresh={state.refresh}
          />
        )}

        {state.tab === 'instances' && (
          <InstancesView
            api={state.api}
            settings={settings}
            instances={state.instances}
            metadata={state.metadata}
            javaRuntimes={state.javaRuntimes}
            detailId={state.selectedDetailId}
            detailInitialTab={detailInitialTab}
            onSelectDetailId={(id) => {
              setDetailInitialTab('overview');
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
            onCheckUpdates={() => state.checkForUpdates(false)}
            onUpdateSettings={state.updateSettings}
            onOpenAccountDrawer={() => setAccountDrawerOpen(true)}
            onRefresh={state.refresh}
            onNotify={state.showToast}
          />
        )}
      </main>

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

      <LiveLogModal
        open={liveLogOpen}
        onClose={() => setLiveLogOpen(false)}
        api={state.api}
        launchStatus={state.launchStatus}
        onNotify={state.showToast}
      />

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

      {state.toast && (
        <div className="cd-toast" role="status" data-testid="craftdeck-toast">
          {state.toast}
        </div>
      )}
    </div>
  );
}
