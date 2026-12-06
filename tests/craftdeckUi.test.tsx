import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createMockCraftDeckApi } from '../apps/desktop/renderer/src/api/mockLauncherApi.js';
import { AccountDrawer } from '../apps/desktop/renderer/src/components/AccountDrawer.js';
import { CommandPalette } from '../apps/desktop/renderer/src/components/CommandPalette.js';
import { DownloadCapsule } from '../apps/desktop/renderer/src/components/DownloadCapsule.js';
import { LiveLogModal } from '../apps/desktop/renderer/src/components/LiveLogModal.js';
import { Sidebar } from '../apps/desktop/renderer/src/components/Sidebar.js';
import { ContentDetailView } from '../apps/desktop/renderer/src/views/ContentDetailView.js';
import { DownloadView } from '../apps/desktop/renderer/src/views/DownloadView.js';
import { HomeView } from '../apps/desktop/renderer/src/views/HomeView.js';
import { InstanceDetailView } from '../apps/desktop/renderer/src/views/InstanceDetailView.js';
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
  it('enforces Direction A tokens and app icon with ZERO green colors', () => {
    const files = [
      path.resolve('apps/desktop/renderer/src/styles/tokens.css'),
      path.resolve('assets/icon.svg')
    ];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      const hexMatches = content.match(/#[0-9a-fA-F]{6}\b/g) ?? [];
      expect(hexMatches.length).toBeGreaterThan(2);
      for (const hex of hexMatches) {
        const hue = rgbToHue(hex);
        if (hue !== null) {
          // Strictly outside green hue band [75deg, 165deg]
          expect(hue < 75 || hue > 165, `Green hue detected in ${file} (${hex}): ${hue}`).toBe(true);
        }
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

    // Empty-instance first-run onboarding state
    const onboardingHtml = renderToStaticMarkup(
      <HomeView
        api={api}
        settings={settings}
        instances={[]}
        javaRuntimes={javas}
        launchStatus={{ status: 'stopped' }}
        healthCheck={null}
        onSelectInstance={async () => undefined}
        onNavigate={() => undefined}
        onOpenInstanceDetail={() => undefined}
        onNotify={() => undefined}
        onRefresh={async () => undefined}
      />
    );
    expect(onboardingHtml).toContain('data-testid="home-onboarding"');
    expect(onboardingHtml).toContain('开始使用 CraftDeck');

    const instancesHtml = renderToStaticMarkup(
      <InstancesView
        api={api}
        settings={settings}
        instances={instances}
        metadata={{}}
        javaRuntimes={javas}
        detailId={null}
        onSelectDetailId={() => undefined}
        onActivateInstance={async () => undefined}
        onNavigate={() => undefined}
        onRefresh={async () => undefined}
        onNotify={() => undefined}
      />
    );
    expect(instancesHtml).toContain('Fabric 1.20.1');

    const detailHtml = renderToStaticMarkup(
      <InstanceDetailView
        api={api}
        settings={settings}
        instance={instances[0]!}
        javaRuntimes={javas}
        isCurrent
        onBack={() => undefined}
        onRefresh={async () => undefined}
        onNotify={() => undefined}
      />
    );
    expect(detailHtml).toContain('data-testid="view-instance-detail"');
    expect(detailHtml).toContain('显示名称');
    expect(detailHtml).toContain('实例 Java');
    expect(detailHtml).toContain('窗口分辨率');
    expect(detailHtml).toContain('额外 JVM 参数');
    expect(detailHtml).toContain('复制实例');
    expect(detailHtml).toContain('移至回收站');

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

    const contentDetailHtml = renderToStaticMarkup(
      <ContentDetailView
        api={api}
        settings={settings}
        project={{
          provider: 'modrinth',
          id: 'sodium',
          slug: 'sodium',
          title: 'Sodium',
          chineseTitle: '钠',
          description: 'Modern rendering engine',
          chineseDescription: '重写渲染引擎，帧数通常能翻倍',
          kind: 'mod',
          downloads: 98_400_000,
          website: 'https://modrinth.com/mod/sodium',
          mcmodUrl: 'https://www.mcmod.cn/class/2812.html'
        }}
        instances={instances}
        targetId={instances[0]!.versionId}
        installed={false}
        onTargetChange={() => undefined}
        onBack={() => undefined}
        onInstalled={() => undefined}
        onNotify={() => undefined}
      />
    );
    expect(contentDetailHtml).toContain('data-testid="view-content-detail"');
    expect(contentDetailHtml).toContain('返回列表');
    expect(contentDetailHtml).toContain('一键安装');
    expect(contentDetailHtml).toContain('MC百科词条');
    expect(contentDetailHtml).toContain('简介与预览');
    expect(contentDetailHtml).toContain('版本列表');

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
    expect(settingsHtml).toContain('启动游戏后');
    expect(settingsHtml).toContain('隐藏到托盘');
    expect(settingsHtml).toContain('默认版本隔离策略');
    expect(settingsHtml).toContain('全部隔离');
    expect(settingsHtml).toContain('仅模组隔离');
    expect(settingsHtml).toContain('关闭隔离');
    expect(settingsHtml).toContain('data-testid="settings-integrations-section"');

    const paletteHtml = renderToStaticMarkup(
      <CommandPalette
        open
        onClose={() => undefined}
        instances={instances}
        metadata={{}}
        selectedVersionId={instances[0]!.versionId}
        launchStatus={{ status: 'stopped' }}
        onSelectInstance={() => undefined}
        onOpenInstanceDetail={() => undefined}
        onLaunchOrStop={() => undefined}
        onOpenGameDir={() => undefined}
        onNavigate={() => undefined}
        onJumpDownload={() => undefined}
        onOpenAccountDrawer={() => undefined}
      />
    );
    expect(paletteHtml).toContain('data-testid="command-palette"');
    expect(paletteHtml).toContain('搜索并下载模组');
    expect(paletteHtml).toContain('搜索并下载数据包');
    expect(paletteHtml).toContain('打开设置');

    const liveLogHtml = renderToStaticMarkup(
      <LiveLogModal
        open
        onClose={() => undefined}
        api={api}
        launchStatus={{ status: 'running', versionId: 'Fabric 1.20.1' }}
        onNotify={() => undefined}
      />
    );
    expect(liveLogHtml).toContain('data-testid="live-log-modal"');
    expect(liveLogHtml).toContain('实时运行日志');
    expect(liveLogHtml).toContain('复制报错');
    expect(settingsHtml).toContain('data-testid="settings-lab-section"');
    expect(settingsHtml).toContain('data-testid="settings-open-source-notices"');
    expect(settingsHtml).toContain('Terracotta');
    expect(settingsHtml).toContain('EasyTier');

    // Account drawer supports offline, Microsoft, and Authlib login modes
    const drawerHtml = renderToStaticMarkup(
      <AccountDrawer
        open
        onClose={() => undefined}
        onOpenSettings={() => undefined}
        api={api}
        accounts={accounts}
        onChanged={async () => undefined}
        onNotify={() => undefined}
      />
    );
    expect(drawerHtml).toContain('data-testid="account-drawer"');
    expect(drawerHtml).toContain('离线');
    expect(drawerHtml).toContain('微软正版');
    expect(drawerHtml).toContain('外置登录');

    // DownloadCapsule shows failed state with retry & dismiss
    const failedCapsuleHtml = renderToStaticMarkup(
      <DownloadCapsule
        api={api}
        gameInstall={null}
        contentInstall={{ status: 'failed', runId: '00000000-0000-4000-8000-000000000001', message: 'net err', completed: 0, total: 1, downloadedBytes: 0 }}
        repairInstall={null}
        onRetryContent={() => undefined}
        onDismissFailed={() => undefined}
      />
    );
    expect(failedCapsuleHtml).toContain('资源下载失败');
    expect(failedCapsuleHtml).toContain('重试');

    // DownloadCapsule shows manual download guide button instead of retry loop when manualDownloads exist
    const manualCapsuleHtml = renderToStaticMarkup(
      <DownloadCapsule
        api={api}
        gameInstall={null}
        contentInstall={{
          status: 'failed',
          runId: '00000000-0000-4000-8000-000000000002',
          message: 'manual required',
          completed: 0,
          total: 1,
          downloadedBytes: 0,
          manualDownloads: [
            {
              fileName: 'mod.jar',
              relativePath: 'mods/mod.jar',
              versionId: 'v1',
              projectId: 'p1',
              versionName: 'Mod 1.0',
              website: 'https://www.curseforge.com/projects/123',
              hashes: {}
            }
          ]
        }}
        repairInstall={null}
        onRetryContent={() => undefined}
        onDismissFailed={() => undefined}
      />
    );
    expect(manualCapsuleHtml).toContain('查看下载指引');
    expect(manualCapsuleHtml).not.toContain('重试');
  });
});
