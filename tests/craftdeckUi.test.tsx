import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createMockCraftDeckApi } from '../apps/desktop/renderer/src/api/mockLauncherApi.js';
import { Sidebar } from '../apps/desktop/renderer/src/components/Sidebar.js';
import { DownloadView } from '../apps/desktop/renderer/src/views/DownloadView.js';
import { HomeView } from '../apps/desktop/renderer/src/views/HomeView.js';
import { InstancesView } from '../apps/desktop/renderer/src/views/InstancesView.js';
import { MultiplayerView } from '../apps/desktop/renderer/src/views/MultiplayerView.js';
import { SettingsView } from '../apps/desktop/renderer/src/views/SettingsView.js';

function rgbToHue(hex: string): number | null {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return null;
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max === min) return null;
  const d = max - min;
  if (max === r) return (((g - b) / d + (g < b ? 6 : 0)) * 60);
  if (max === g) return (((b - r) / d + 2) * 60);
  return (((r - g) / d + 4) * 60);
}

describe('CraftDeck UI views & design constraints', () => {
  it('enforces Direction A tokens with ZERO green colors', () => {
    const tokensCss = fs.readFileSync(
      path.resolve('apps/desktop/renderer/src/styles/tokens.css'),
      'utf8'
    );
    const hexMatches = tokensCss.match(/#[0-9a-fA-F]{6}\b/g) ?? [];
    expect(hexMatches.length).toBeGreaterThan(5);
    for (const hex of hexMatches) {
      const hue = rgbToHue(hex);
      if (hue !== null) {
        // Strictly outside green hue band [75deg, 165deg]
        expect(hue < 75 || hue > 165, `Green hue detected in ${hex}: ${hue}`).toBe(true);
      }
    }
  });

  it('toggles Multiplayer nav item based on enableMultiplayer and keeps license notices visible', async () => {
    const api = createMockCraftDeckApi();
    const settings = await api.settings.read();
    const instances = await api.launcher.scanVersions();
    const accounts = await api.accounts.catalog();
    const javas = await api.launcher.scanJava();

    const sidebarOff = renderToStaticMarkup(
      <Sidebar
        activeTab="home"
        enableMultiplayer={false}
        onSelectTab={() => undefined}
        accounts={accounts}
        fallbackPlayerName="Alex"
        onOpenAccountDrawer={() => undefined}
      />
    );
    expect(sidebarOff).not.toContain('data-testid="nav-multiplayer"');

    const sidebarOn = renderToStaticMarkup(
      <Sidebar
        activeTab="home"
        enableMultiplayer
        onSelectTab={() => undefined}
        accounts={accounts}
        fallbackPlayerName="Alex"
        onOpenAccountDrawer={() => undefined}
      />
    );
    expect(sidebarOn).toContain('data-testid="nav-multiplayer"');

    const homeHtml = renderToStaticMarkup(
      <HomeView
        api={api}
        settings={settings}
        instances={instances}
        launchStatus={{ status: 'stopped' }}
        healthCheck={{ ok: true, checkedAt: '2026-01-01T00:00:00Z', items: [] }}
        onSelectInstance={async () => undefined}
        onNavigate={() => undefined}
        onOpenInstanceDetail={() => undefined}
        onNotify={() => undefined}
        onRefresh={async () => undefined}
      />
    );
    expect(homeHtml).toContain('data-testid="home-launch-btn"');

    const instancesHtml = renderToStaticMarkup(
      <InstancesView
        api={api}
        settings={settings}
        instances={instances}
        metadata={{}}
        detailId={null}
        onSelectDetailId={() => undefined}
        onActivateInstance={async () => undefined}
        onNavigate={() => undefined}
        onRefresh={async () => undefined}
        onNotify={() => undefined}
      />
    );
    expect(instancesHtml).toContain('Fabric 1.20.1');

    const downloadHtml = renderToStaticMarkup(
      <DownloadView
        api={api}
        settings={settings}
        instances={instances}
        onGameInstallStarted={() => undefined}
        onNotify={() => undefined}
      />
    );
    expect(downloadHtml).toContain('data-testid="view-download"');

    const mpHtml = renderToStaticMarkup(
      <MultiplayerView
        api={api}
        settings={{ ...settings, enableMultiplayer: true }}
        snapshot={{ phase: 'idle', role: 'none', kernelId: 'mock' }}
        serverAddress={null}
        onNotify={() => undefined}
        onRefresh={async () => undefined}
      />
    );
    expect(mpHtml).toContain('我是房主');
    expect(mpHtml).toContain('加入好友');

    const settingsHtml = renderToStaticMarkup(
      <SettingsView
        api={api}
        settings={settings}
        javaRuntimes={javas}
        onUpdateSettings={async () => undefined}
        onOpenAccountDrawer={() => undefined}
        onNotify={() => undefined}
      />
    );
    expect(settingsHtml).toContain('data-testid="settings-lab-section"');
    expect(settingsHtml).toContain('data-testid="settings-open-source-notices"');
    expect(settingsHtml).toContain('Terracotta');
    expect(settingsHtml).toContain('EasyTier');
  });
});
