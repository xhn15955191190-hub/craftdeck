import React from 'react';
import { FolderOpen } from '@phosphor-icons/react';
import { MULTIPLAYER_ABOUT_NOTICES } from '../../../../../src/multiplayer/aboutNotices.js';
import type { JavaRuntimeInfo } from '../../../../../src/launcher/javaRuntimeManager.js';
import type { LauncherSettings } from '../../../../../src/launcher/launcherSchemas.js';
import type { CraftDeckApi } from '../api/launcherApi.js';
import { Button, ToggleSwitch } from '../components/UiPrimitives.js';

export function SettingsView({
  api,
  settings,
  javaRuntimes,
  onUpdateSettings,
  onOpenAccountDrawer,
  onNotify
}: {
  api: CraftDeckApi;
  settings: LauncherSettings;
  javaRuntimes: JavaRuntimeInfo[];
  onUpdateSettings: (patch: Partial<LauncherSettings>) => Promise<unknown>;
  onOpenAccountDrawer: () => void;
  onNotify: (msg: string) => void;
}) {
  async function pickRoot() {
    const dir = await api.dialogs.selectDirectory();
    if (!dir) return;
    await onUpdateSettings({ minecraftRoot: dir });
    onNotify('已更新 .minecraft 游戏根目录');
  }

  return (
    <div className="cd-view" data-testid="view-settings">
      <div className="cd-view-header">
        <div>
          <h1 className="cd-title">设置</h1>
          <p className="cd-subtitle">统一管理外观主题、账号、Java 运行时、下载加速及实验室开关。</p>
        </div>
      </div>

      <section className="cd-card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div className="cd-row">
          <div>
            <div style={{ fontWeight: 600 }}>界面主题</div>
            <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>CraftDeck 采用无绿色的中性石板与钴蓝极简界面</div>
          </div>
          <div style={{ width: 160 }}>
            <select
              className="cd-select"
              value={settings.theme ?? 'light'}
              onChange={(e) => void onUpdateSettings({ theme: e.target.value as LauncherSettings['theme'] })}
            >
              <option value="light">浅色模式</option>
              <option value="dark">深色模式</option>
              <option value="system">跟随系统</option>
            </select>
          </div>
        </div>

        <div className="cd-row">
          <div>
            <div style={{ fontWeight: 600 }}>游戏账号</div>
            <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>支持离线账号、微软正版与 Authlib 外置登录</div>
          </div>
          <Button onClick={onOpenAccountDrawer}>管理游戏账号</Button>
        </div>
      </section>

      <section className="cd-card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <h3 style={{ margin: 0, fontSize: 15 }}>游戏路径与 Java 运行时</h3>
        <div style={{ display: 'flex', gap: 8 }}>
          <input
            className="cd-input mono"
            value={settings.minecraftRoot}
            onChange={(e) => void onUpdateSettings({ minecraftRoot: e.target.value })}
            placeholder=".minecraft 根目录"
          />
          <Button onClick={() => void pickRoot()}>
            <FolderOpen size={15} />
            <span>浏览</span>
          </Button>
        </div>
        <div className="cd-grid-2">
          <label>
            <div style={{ fontSize: 12, color: 'var(--ink-secondary)', marginBottom: 4 }}>Java 路径</div>
            <select
              className="cd-select mono"
              value={settings.javaPath}
              onChange={(e) => void onUpdateSettings({ javaPath: e.target.value })}
            >
              <option value="">自动选择 / 手动填写</option>
              {javaRuntimes.map((j) => (
                <option key={j.path} value={j.path}>
                  {j.version ? `Java ${j.version.major} (${j.version.version})` : j.executable} - {j.path}
                </option>
              ))}
            </select>
          </label>
          <label>
            <div style={{ fontSize: 12, color: 'var(--ink-secondary)', marginBottom: 4 }}>默认下载源</div>
            <select
              className="cd-select"
              value={settings.downloadSourceMode ?? 'auto'}
              onChange={(e) => void onUpdateSettings({ downloadSourceMode: e.target.value as LauncherSettings['downloadSourceMode'] })}
            >
              <option value="auto">智能优选（自动切换 BMCLAPI / 官方）</option>
              <option value="bmclapi">BMCLAPI 镜像加速</option>
              <option value="official">Mojang / 官方直连</option>
            </select>
          </label>
        </div>
      </section>

      <section className="cd-card" data-testid="settings-lab-section" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <h3 style={{ margin: 0, fontSize: 15 }}>实验室功能</h3>
        <div className="cd-row">
          <div>
            <div style={{ fontWeight: 600 }}>开启内置联机（Terracotta 陶瓦内核）</div>
            <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
              开启后左侧导航栏显示「联机」入口；关闭时不会下载或启动任何联机子进程。
            </div>
          </div>
          <ToggleSwitch
            label="开启内置联机"
            checked={settings.enableMultiplayer === true}
            onChange={(next) => {
              void onUpdateSettings({ enableMultiplayer: next }).then(() =>
                onNotify(next ? '已开启联机功能' : '已关闭联机功能并清理后台会话')
              );
            }}
          />
        </div>
      </section>

      <section className="cd-card" data-testid="settings-open-source-notices" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <h3 style={{ margin: 0, fontSize: 15 }}>关于 CraftDeck 与开源许可</h3>
        <p style={{ margin: 0, fontSize: 12.5, color: 'var(--ink-muted)' }}>
          CraftDeck 遵循 MIT 开源协议。下列组件许可证完整文本位于程序目录 <code className="mono">licenses/launcher/</code> 与 <code className="mono">licenses/multiplayer/</code>（无论联机开关是否开启均展示）。
        </p>
        <div className="cd-list">
          {MULTIPLAYER_ABOUT_NOTICES.components.map((c) => (
            <div key={c.id} className="cd-list-item">
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 600 }}>
                  {c.name} {c.version || ''} <span style={{ color: 'var(--ink-muted)', fontWeight: 400 }}>· {c.license}</span>
                </div>
                <div className="cd-truncate" style={{ fontSize: 12, color: 'var(--ink-muted)' }}>{c.role}</div>
              </div>
              <Button size="sm" onClick={() => void api.openExternalHttps(c.homepage)}>上游仓库</Button>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
