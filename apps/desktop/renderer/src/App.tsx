import React, { useState } from 'react';
import { AccountDrawer } from './components/AccountDrawer.js';
import { DownloadCapsule } from './components/DownloadCapsule.js';
import { Sidebar } from './components/Sidebar.js';
import { TitleBar } from './components/TitleBar.js';
import { useCraftDeck } from './hooks/useCraftDeck.js';
import { DownloadView } from './views/DownloadView.js';
import { HomeView } from './views/HomeView.js';
import { InstancesView } from './views/InstancesView.js';
import { MultiplayerView } from './views/MultiplayerView.js';
import { SettingsView } from './views/SettingsView.js';

export function App() {
  const state = useCraftDeck();
  const [accountDrawerOpen, setAccountDrawerOpen] = useState(false);

  if (!state.ready || !state.settings) {
    return (
      <div className="cd-shell">
        <TitleBar api={state.api} />
        <div style={{ display: 'grid', placeItems: 'center', color: 'var(--ink-muted)' }}>
          正在初始化 CraftDeck…
        </div>
      </div>
    );
  }

  const settings = state.settings;
  const enableMultiplayer = settings.enableMultiplayer === true;

  return (
    <div className="cd-shell" data-testid="craftdeck-app">
      <TitleBar api={state.api} />
      <div className="cd-body">
        <Sidebar
          activeTab={state.tab}
          enableMultiplayer={enableMultiplayer}
          onSelectTab={(next) => {
            state.setSelectedDetailId(null);
            state.setTab(next);
          }}
          accounts={state.accounts}
          fallbackPlayerName={settings.playerName}
          onOpenAccountDrawer={() => setAccountDrawerOpen(true)}
        />
        <main className="cd-main">
          {state.tab === 'home' && (
            <HomeView
              api={state.api}
              settings={settings}
              instances={state.instances}
              launchStatus={state.launchStatus}
              healthCheck={state.healthCheck}
              onSelectInstance={async (versionId) => {
                await state.updateSettings({ selectedVersionId: versionId });
              }}
              onNavigate={state.setTab}
              onOpenInstanceDetail={(id) => {
                state.setSelectedDetailId(id);
                state.setTab('instances');
              }}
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
              detailId={state.selectedDetailId}
              onSelectDetailId={state.setSelectedDetailId}
              onActivateInstance={async (versionId) => {
                await state.updateSettings({ selectedVersionId: versionId });
                state.showToast(`已切换当前实例为 ${versionId}`);
              }}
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
              onGameInstallStarted={(snap) => state.setGameInstall(snap)}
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
              onUpdateSettings={state.updateSettings}
              onOpenAccountDrawer={() => setAccountDrawerOpen(true)}
              onNotify={state.showToast}
            />
          )}
        </main>
      </div>

      <AccountDrawer
        open={accountDrawerOpen}
        onClose={() => setAccountDrawerOpen(false)}
        api={state.api}
        accounts={state.accounts}
        onChanged={state.refresh}
        onNotify={state.showToast}
      />

      <DownloadCapsule
        api={state.api}
        gameInstall={state.gameInstall}
        contentInstall={state.contentInstall}
        repairInstall={state.repairInstall}
      />

      {state.toast && (
        <div className="cd-toast" role="status" data-testid="craftdeck-toast">
          {state.toast}
        </div>
      )}
    </div>
  );
}
