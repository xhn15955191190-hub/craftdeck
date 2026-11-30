import React, { useEffect, useState, type ReactNode } from 'react';
import { MULTIPLAYER_ABOUT_NOTICES } from '../../../../../src/multiplayer/aboutNotices.js';
import type { LauncherAccountCatalog } from '../../../../../src/desktop/launcherAccountSchemas.js';
import type { JavaRuntimeInfo } from '../../../../../src/launcher/javaRuntimeManager.js';
import type { LauncherSettings } from '../../../../../src/launcher/launcherSchemas.js';
import type { CraftDeckApi } from '../api/launcherApi.js';
import { Badge, Button, Segment, ToggleSwitch } from '../components/UiPrimitives.js';

function Section({
  title,
  description,
  children,
  testId
}: {
  title: string;
  description: string;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <section className="cd-setting-section" data-testid={testId}>
      <div className="cd-setting-label">
        <h2>{title}</h2>
        <p>{description}</p>
      </div>
      <div className="cd-setting-panel">{children}</div>
    </section>
  );
}

function providerLabel(provider: string | undefined, serverName?: string): string {
  if (provider === 'microsoft') return '微软正版';
  if (provider === 'authlib') return serverName || '外置登录';
  return '离线账号';
}

export function SettingsView({
  api,
  settings,
  javaRuntimes,
  accounts,
  onUpdateSettings,
  onOpenAccountDrawer,
  onNotify
}: {
  api: CraftDeckApi;
  settings: LauncherSettings;
  javaRuntimes: JavaRuntimeInfo[];
  accounts?: LauncherAccountCatalog | null;
  onUpdateSettings: (patch: Partial<LauncherSettings>) => Promise<unknown>;
  onOpenAccountDrawer: () => void;
  onNotify: (msg: string) => void;
}) {
  const [memory, setMemory] = useState(String(settings.maxMemoryMb));
  useEffect(() => setMemory(String(settings.maxMemoryMb)), [settings.maxMemoryMb]);

  async function save(patch: Partial<LauncherSettings>, message: string) {
    try {
      await onUpdateSettings(patch);
      onNotify(message);
    } catch (error) {
      onNotify(error instanceof Error ? error.message : '保存失败');
    }
  }

  async function pickRoot() {
    const dir = await api.dialogs.selectDirectory();
    if (!dir) return;
    await save({ minecraftRoot: dir }, '游戏目录已更新');
  }

  function commitMemory() {
    const value = Number(memory);
    if (!Number.isInteger(value) || value < 512 || value > 65536) {
      setMemory(String(settings.maxMemoryMb));
      onNotify('内存上限需在 512 到 65536 MB 之间');
      return;
    }
    if (value !== settings.maxMemoryMb) void save({ maxMemoryMb: value }, `默认内存上限改为 ${value} MB`);
  }

  const active = accounts?.activeAccountId
    ? accounts.accounts.find((a) => a.id === accounts.activeAccountId)
    : undefined;
  const javaKnown = javaRuntimes.some((j) => j.path === settings.javaPath);

  return (
    <div className="cd-view" data-testid="view-settings">
      <div className="cd-title-row">
        <div>
          <h1 className="cd-title">设置</h1>
          <p className="cd-subline">每一项修改后立即保存。</p>
        </div>
      </div>

      <div className="cd-settings">
        <Section title="外观" description="浅色是默认主题。跟随系统会随 Windows 的设置切换。">
          <Segment
            label="界面主题"
            value={settings.theme ?? 'light'}
            onChange={(theme) => void save({ theme }, '主题已切换')}
            items={[
              { id: 'light', label: '浅色' },
              { id: 'dark', label: '深色' },
              { id: 'system', label: '跟随系统' }
            ]}
          />
        </Section>

        <Section title="账号" description="启动游戏时使用的账号。支持离线、微软正版和外置登录。">
          <div className="cd-switch-row" style={{ alignItems: 'center' }}>
            <div style={{ minWidth: 0 }}>
              <div className="cd-cell-title truncate">{active?.profile.name ?? settings.playerName}</div>
              <div className="cd-cell-sub">{providerLabel(active?.provider, active?.serverName)}</div>
            </div>
            <Button onClick={onOpenAccountDrawer}>管理账号</Button>
          </div>
        </Section>

        <Section title="游戏目录" description="CraftDeck 从这个 .minecraft 目录读取和安装实例。">
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              className="cd-input code"
              readOnly
              value={settings.minecraftRoot}
              placeholder="尚未选择目录"
              aria-label="游戏目录"
              title={settings.minecraftRoot}
            />
            <Button onClick={() => void pickRoot()}>浏览</Button>
          </div>
        </Section>

        <Section title="Java 与内存" description="实例没有单独设置时使用这里的值。">
          <label className="cd-field">
            <span>Java</span>
            <select
              className="cd-select"
              value={settings.javaPath}
              onChange={(e) => void save({ javaPath: e.target.value }, e.target.value ? 'Java 已更新' : '改为自动选择 Java')}
            >
              <option value="">自动选择（按实例需要的版本）</option>
              {!javaKnown && settings.javaPath && <option value={settings.javaPath}>{settings.javaPath}</option>}
              {javaRuntimes.map((j) => (
                <option key={j.path} value={j.path}>
                  {j.version ? `Java ${j.version.major}（${j.version.version}）` : j.executable} · {j.path}
                </option>
              ))}
            </select>
            <span className="cd-field-help">检测到 {javaRuntimes.length} 个 Java。启动时会自动检查版本是否合适。</span>
          </label>
          <label className="cd-field" style={{ maxWidth: 240 }}>
            <span>默认最大内存（MB）</span>
            <input
              className="cd-input num"
              inputMode="numeric"
              value={memory}
              onChange={(e) => setMemory(e.target.value)}
              onBlur={commitMemory}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              }}
            />
          </label>
        </Section>

        <Section title="下载源" description="国内网络建议保持自动，失败时会换另一个源重试。">
          <Segment
            label="下载源"
            value={settings.downloadSourceMode ?? 'auto'}
            onChange={(downloadSourceMode) => void save({ downloadSourceMode }, '下载源已更新')}
            items={[
              { id: 'auto', label: '自动' },
              { id: 'bmclapi', label: 'BMCLAPI 镜像' },
              { id: 'official', label: '官方' }
            ]}
          />
        </Section>

        <Section title="实验室" description="还在打磨的功能，默认关闭。" testId="settings-lab-section">
          <div className="cd-switch-row">
            <div>
              <div className="cd-switch-row-title">
                一键联机
                <Badge tone="warning">实验性</Badge>
              </div>
              <p className="cd-subline">基于 Terracotta 与 EasyTier。打开后侧栏出现「联机」；关闭时不会下载或运行任何联机组件。</p>
            </div>
            <ToggleSwitch
              label="一键联机"
              checked={settings.enableMultiplayer === true}
              onChange={(next) => void save({ enableMultiplayer: next }, next ? '已打开联机，侧栏出现「联机」' : '已关闭联机并结束后台会话')}
            />
          </div>
        </Section>

        <Section
          title="关于与开源协议"
          description="CraftDeck 0.1.0，MIT 协议。第三方组件的完整许可证随程序放在 licenses 目录。"
          testId="settings-open-source-notices"
        >
          <div className="cd-rows">
            {MULTIPLAYER_ABOUT_NOTICES.components.map((c) => (
              <div key={c.id} className="cd-row">
                <div style={{ minWidth: 0 }}>
                  <div className="cd-cell-title truncate">
                    {c.name} {c.version ? <span className="num muted">{c.version}</span> : null}
                  </div>
                  <div className="cd-cell-sub truncate" title={`${c.license} · ${c.role}`}>
                    {c.license} · {c.role}
                  </div>
                </div>
                <button type="button" className="cd-text-action" onClick={() => void api.openExternalHttps(c.homepage)}>
                  上游仓库
                </button>
              </div>
            ))}
          </div>
        </Section>
      </div>
    </div>
  );
}
