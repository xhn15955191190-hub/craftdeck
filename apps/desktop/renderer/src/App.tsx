import React, { useState } from 'react';
import { AccountDrawer } from './components/AccountDrawer.js';
import { DownloadCapsule } from './components/DownloadCapsule.js';
import { Sidebar } from './components/Sidebar.js';
import { TitleBar } from './components/TitleBar.js';
import { useCraftDeck } from './hooks/useCraftDeck.js';
import { DownloadView } from './views/DownloadView.js';
import { HomeView } from './views/HomeView.js';
import type { DetailTab } from './views/InstanceDetailView.js';
import { InstancesView } from './views/InstancesView.js';
import { MultiplayerView } from './views/MultiplayerView.js';
import { SettingsView } from './views/SettingsView.js';

export function App() {
  const state = useCraftDeck();
  const [accountDrawerOpen, setAccountDrawerOpen] = useState(false);
  const [detailInitialTab, setDetailInitialTab] = useState<DetailTab>('overview');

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

  return (
    <div className="cd-app" data-testid="craftdeck-app">
      <TitleBar
        api={state.api}
        minecraftRoot={settings.minecraftRoot}
        onPickRoot={() => void pickRoot()}
        task={
          <DownloadCapsule
            api={state.api}
            gameInstall={state.gameInstall}
            contentInstall={state.contentInstall}
            packInstall={state.packInstall}
            repairInstall={state.repairInstall}
            onRetryGame={(id) => void state.retryGameInstall(id)}
            onRetryContent={(id) => void state.retryContentInstall(id)}
            onRetryPack={(id) => void state.retryPackInstall(id)}
            onRetryRepair={(id) => void state.retryRepairInstall(id)}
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
        fallbackPlayerName={settings.playerName}
        onOpenAccountDrawer={() => setAccountDrawerOpen(true)}
        instanceCount={state.instances.length}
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
            onOpenInstanceDetail={(id) => {
              setDetailInitialTab('diagnostics');
              state.setSelectedDetailId(id);
              state.setTab('instances');
            }}
            onPickRoot={() => void pickRoot()}
            onOpenAccountDrawer={() => setAccountDrawerOpen(true)}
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
            onPackInstallStarted={(snap) => state.setPackInstall(snap)}
            onNavigate={state.setTab}
            onRefresh={state.refresh}
            onNotify={state.showToast}
          />
        )}

        {state.tab === 'download' && (
          <DownloadView
            api={state.api}
            settings={settings}
            instances={state.instances}
            metadata={state.metadata}
            contentInstallStatus={state.contentInstall?.status}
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
        onChanged={state.refresh}
        onNotify={state.showToast}
      />

      {state.toast && (
        <div className="cd-toast" role="status" data-testid="craftdeck-toast">
          {state.toast}
        </div>
      )}
    </div>
  );
}
