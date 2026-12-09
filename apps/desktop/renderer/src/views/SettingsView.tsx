import React, { useEffect, useState, type ReactNode } from 'react';
import { MULTIPLAYER_ABOUT_NOTICES } from '../../../../../src/multiplayer/aboutNotices.js';
import type { LauncherAccountCatalog } from '../../../../../src/desktop/launcherAccountSchemas.js';
import type { LauncherUpdateCheckResult, LauncherUpdateDownloadState } from '../../../../../src/launcher/appUpdater.js';
import type { JavaRuntimeInfo } from '../../../../../src/launcher/javaRuntimeManager.js';
import { checkJvmPresetCompatibility, JVM_OPTIMIZATION_PRESETS, type JvmPresetId } from '../../../../../src/launcher/jvmPresets.js';
import type { DiscoveredMinecraftRoot } from '../../../../../src/launcher/launcherDiscovery.js';
import type { LauncherSettings } from '../../../../../src/launcher/launcherSchemas.js';
import type { DownloadSourceProbeResult } from '../../../../../src/launcher/networkSpeedTest.js';
import type { MemorySuggestion } from '../../../../../src/launcher/runtimeAdvisor.js';
import type { LauncherStorageReport, StorageCleanTarget } from '../../../../../src/launcher/storageManager.js';
import type { CraftDeckApi } from '../api/launcherApi.js';
import { formatErrorMessage } from '../errors.js';
import { formatBytes, shortPath } from '../format.js';
import { Badge, Button, Segment, Tabs, ToggleSwitch } from '../components/UiPrimitives.js';
import { clearDownloadViewCaches } from './downloadSearchCache.js';

type SettingsGroup = 'all' | 'general' | 'runtime' | 'services' | 'about';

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

const UUID_PATTERN = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

export function SettingsView({
  api,
  settings,
  javaRuntimes,
  accounts,
  updateInfo,
  updateDownload,
  onCheckUpdates,
  onDownloadUpdate,
  onCancelUpdateDownload,
  onInstallUpdate,
  onUpdateSettings,
  onOpenAccountDrawer,
  onRefresh,
  onNotify
}: {
  api: CraftDeckApi;
  settings: LauncherSettings;
  javaRuntimes: JavaRuntimeInfo[];
  accounts?: LauncherAccountCatalog | null;
  updateInfo?: LauncherUpdateCheckResult | null;
  updateDownload?: LauncherUpdateDownloadState;
  onCheckUpdates?: () => Promise<LauncherUpdateCheckResult | null>;
  onDownloadUpdate?: () => Promise<void>;
  onCancelUpdateDownload?: () => Promise<void>;
  onInstallUpdate?: () => Promise<void>;
  onUpdateSettings: (patch: Partial<LauncherSettings>) => Promise<unknown>;
  onOpenAccountDrawer: () => void;
  onRefresh?: () => Promise<void>;
  onNotify: (msg: string) => void;
}) {
  const [memory, setMemory] = useState(String(settings.maxMemoryMb));
  const [extraJvmArgs, setExtraJvmArgs] = useState(settings.extraJvmArgs ?? '');
  const [httpProxyUrl, setHttpProxyUrl] = useState(settings.httpProxyUrl ?? '');
  const [contentMirrorUrl, setContentMirrorUrl] = useState(settings.contentMirrorUrl ?? '');
  const [group, setGroup] = useState<SettingsGroup>('all');
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [msClientId, setMsClientId] = useState('');
  const [savedMsClientId, setSavedMsClientId] = useState('');
  const [cfKey, setCfKey] = useState('');
  const [cfConfigured, setCfConfigured] = useState(false);
  const [secureStorageOk, setSecureStorageOk] = useState(true);
  const [savingService, setSavingService] = useState(false);

  // Auto-discover roots, smart memory suggestion & disk storage analyzer
  const [discoveredRoots, setDiscoveredRoots] = useState<DiscoveredMinecraftRoot[] | null>(null);
  const [discoveringRoots, setDiscoveringRoots] = useState(false);
  const [vanillaMemRec, setVanillaMemRec] = useState<MemorySuggestion | null>(null);
  const [modpackMemRec, setModpackMemRec] = useState<MemorySuggestion | null>(null);
  const [storageReport, setStorageReport] = useState<LauncherStorageReport | null>(null);
  const [scanningStorage, setScanningStorage] = useState(false);
  const [cleaningTarget, setCleaningTarget] = useState<StorageCleanTarget | null>(null);
  const [speedResults, setSpeedResults] = useState<DownloadSourceProbeResult[] | null>(null);
  const [testingSpeed, setTestingSpeed] = useState(false);
  const [migratingConfig, setMigratingConfig] = useState(false);
  const [rescanningJava, setRescanningJava] = useState(false);
  const [installingJavaMajor, setInstallingJavaMajor] = useState<8 | 17 | 21 | null>(null);

  useEffect(() => setMemory(String(settings.maxMemoryMb)), [settings.maxMemoryMb]);
  useEffect(() => setExtraJvmArgs(settings.extraJvmArgs ?? ''), [settings.extraJvmArgs]);
  useEffect(() => setHttpProxyUrl(settings.httpProxyUrl ?? ''), [settings.httpProxyUrl]);
  useEffect(() => setContentMirrorUrl(settings.contentMirrorUrl ?? ''), [settings.contentMirrorUrl]);

  useEffect(() => {
    let live = true;
    void api.defaults().then((info) => {
      if (!live) return;
      setMsClientId(info.microsoftClientId);
      setSavedMsClientId(info.microsoftClientId);
      setCfConfigured(info.curseForgeConfigured);
      setSecureStorageOk(info.secureStorageAvailable);
    }).catch(() => undefined);
    void Promise.all([
      api.launcher.recommendMemory?.({ isModpack: false, modCount: 0 }).catch(() => null),
      api.launcher.recommendMemory?.({ isModpack: true, modCount: 80 }).catch(() => null)
    ]).then(([v, m]) => {
      if (!live) return;
      if (v) setVanillaMemRec(v);
      if (m) setModpackMemRec(m);
    });
    return () => { live = false; };
  }, [api]);

  async function runDiscoverRoots() {
    if (!api.launcher.discoverRoots) return;
    setDiscoveringRoots(true);
    try {
      const list = await api.launcher.discoverRoots({ currentRoot: settings.minecraftRoot });
      setDiscoveredRoots(list);
      if (list.length === 0) onNotify('未在常见路径检测到其他 .minecraft 目录');
    } catch (error) {
      onNotify(formatErrorMessage(error, '扫描游戏目录失败'));
    } finally {
      setDiscoveringRoots(false);
    }
  }

  async function scanStorage() {
    if (!api.storage?.analyze) return;
    setScanningStorage(true);
    try {
      const report = await api.storage.analyze({ minecraftRoot: settings.minecraftRoot });
      setStorageReport(report);
    } catch (error) {
      onNotify(formatErrorMessage(error, '扫描磁盘占用失败'));
    } finally {
      setScanningStorage(false);
    }
  }

  async function cleanStorage(target: StorageCleanTarget, label: string) {
    if (!api.storage?.clean) return;
    setCleaningTarget(target);
    try {
      const res = await api.storage.clean({ minecraftRoot: settings.minecraftRoot, target });
      onNotify(
        res.deletedFiles > 0
          ? `已${label}：清理 ${res.deletedFiles} 个文件，释放 ${formatBytes(res.freedBytes)}`
          : `无需${label}，当前没有可清理的旧文件`
      );
      await scanStorage();
    } catch (error) {
      onNotify(formatErrorMessage(error, `${label}失败`));
    } finally {
      setCleaningTarget(null);
    }
  }

  function applyGlobalJvmPreset(presetId: JvmPresetId) {
    const matchedJava = javaRuntimes.find((j) => j.path === settings.javaPath);
    const check = checkJvmPresetCompatibility(presetId, matchedJava?.version?.major);
    if (!check.compatible && check.warning) {
      onNotify(check.warning);
      return;
    }
    setExtraJvmArgs(check.preset.args);
    void save({ extraJvmArgs: check.preset.args }, `已应用全局 JVM 预设：${check.preset.label}`);
  }

  async function runSpeedTest() {
    if (!api.launcher.speedTest) return;
    setTestingSpeed(true);
    try {
      const results = await api.launcher.speedTest();
      setSpeedResults(results);
    } catch (error) {
      onNotify(formatErrorMessage(error, '下载源测速失败'));
    } finally {
      setTestingSpeed(false);
    }
  }

  async function exportConfigBundle() {
    if (!api.launcher.exportConfigBundle || !api.dialogs.selectSaveZip) return;
    const outputPath = await api.dialogs.selectSaveZip('craftdeck-config-backup');
    if (!outputPath) return;
    setMigratingConfig(true);
    try {
      const res = await api.launcher.exportConfigBundle({ outputPath });
      onNotify(`已导出启动器配置备份（共 ${res.includedFiles.length} 项）到 ${shortPath(res.outputPath, 2)}`);
    } catch (error) {
      onNotify(formatErrorMessage(error, '导出启动器配置失败'));
    } finally {
      setMigratingConfig(false);
    }
  }

  async function importConfigBundle() {
    if (!api.launcher.importConfigBundle) return;
    const bundlePath = await api.dialogs.selectFile([{ name: 'CraftDeck 配置备份 (.zip)', extensions: ['zip'] }]);
    if (!bundlePath) return;
    setMigratingConfig(true);
    try {
      const res = await api.launcher.importConfigBundle({ bundlePath });
      await onRefresh?.();
      onNotify(`已恢复 ${res.restoredFiles.length} 项启动器配置，立即生效`);
    } catch (error) {
      onNotify(formatErrorMessage(error, '导入启动器配置失败'));
    } finally {
      setMigratingConfig(false);
    }
  }

  async function rescanJava() {
    setRescanningJava(true);
    try {
      const list = await api.launcher.scanJava({ forceRefresh: true });
      await onRefresh?.();
      onNotify(`已重新扫描系统 Java，共检测到 ${list.length} 个运行时`);
    } catch (error) {
      onNotify(formatErrorMessage(error, '扫描 Java 失败'));
    } finally {
      setRescanningJava(false);
    }
  }

  async function installOfficialJava(major: 8 | 17 | 21) {
    if (!api.launcher.installJava) return;
    setInstallingJavaMajor(major);
    onNotify(`正在下载并校验官方 Adoptium Java ${major}，请稍候…`);
    try {
      const res = await api.launcher.installJava({ major });
      await api.launcher.scanJava({ forceRefresh: true });
      await onRefresh?.();
      onNotify(`Java ${res.major}（${res.releaseName}）已安装就绪，自动选择会优先使用`);
    } catch (error) {
      onNotify(formatErrorMessage(error, `下载 Java ${major} 失败`));
    } finally {
      setInstallingJavaMajor(null);
    }
  }

  async function openDualGpuHelper() {
    if (!api.launcher.openGraphicsSettings) return;
    const preferred = settings.javaPath || javaRuntimes[0]?.path || '';
    try {
      const res = await api.launcher.openGraphicsSettings({ javaPath: preferred });
      onNotify(
        res.copiedJavaPath
          ? '已复制 javaw.exe 路径并打开 Windows 图形设置：点击「浏览」粘贴路径并选「高性能」即可启用独显'
          : '已打开 Windows 图形设置，请添加 javaw.exe 并设为「高性能」'
      );
    } catch (error) {
      onNotify(formatErrorMessage(error, '打开 Windows 图形设置失败'));
    }
  }

  async function save(patch: Partial<LauncherSettings>, message: string) {
    try {
      await onUpdateSettings(patch);
      onNotify(message);
    } catch (error) {
      onNotify(formatErrorMessage(error, '保存失败'));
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

  async function saveMicrosoftClientId(nextId: string) {
    const clean = nextId.trim();
    if (clean && !UUID_PATTERN.test(clean)) {
      onNotify('微软 Client ID 格式不正确，应为 UUID');
      return;
    }
    setSavingService(true);
    try {
      const updated = await api.configure({ microsoftClientId: clean });
      setMsClientId(updated.microsoftClientId);
      setSavedMsClientId(updated.microsoftClientId);
      await onRefresh?.();
      onNotify(clean ? '已保存微软 Client ID，现在可在账号抽屉登录正版' : '已清除微软 Client ID');
    } catch (error) {
      onNotify(formatErrorMessage(error, '保存微软 Client ID 失败'));
    } finally {
      setSavingService(false);
    }
  }

  async function saveCurseForgeKey(value: string | null) {
    setSavingService(true);
    try {
      const updated = await api.configure({ curseForgeApiKey: value });
      clearDownloadViewCaches();
      setCfConfigured(updated.curseForgeConfigured);
      setCfKey('');
      onNotify(value ? '已加密保存 CurseForge API Key' : '已移除 CurseForge API Key');
    } catch (error) {
      onNotify(formatErrorMessage(error, '更新 CurseForge API Key 失败'));
    } finally {
      setSavingService(false);
    }
  }

  const active = accounts?.activeAccountId
    ? accounts.accounts.find((a) => a.id === accounts.activeAccountId)
    : undefined;
  const javaKnown = javaRuntimes.some((j) => j.path === settings.javaPath);
  const msDirty = msClientId.trim() !== savedMsClientId;

  const show = (g: Exclude<SettingsGroup, 'all'>) => group === 'all' || group === g;

  return (
    <div className="cd-view" data-testid="view-settings">
      <div className="cd-title-row">
        <div>
          <h1 className="cd-title">设置</h1>
          <p className="cd-subline">每一项修改后立即保存。</p>
        </div>
      </div>

      <Tabs
        label="设置分类"
        value={group}
        onChange={setGroup}
        items={[
          { id: 'all', label: '全部' },
          { id: 'general', label: '外观与行为' },
          { id: 'runtime', label: '游戏与下载' },
          { id: 'services', label: '账号与服务' },
          { id: 'about', label: '实验与关于' }
        ]}
      />

      <div className="cd-settings">
        {show('general') && (
        <Section title="外观与窗口" description="浅色是默认主题。跟随系统会随 Windows 的设置切换。">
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
          <div className="cd-field">
            <span>启动游戏后</span>
            <Segment
              label="启动游戏后窗口行为"
              value={settings.afterLaunchAction ?? 'keep'}
              onChange={(afterLaunchAction) => void save({ afterLaunchAction }, '已更新启动后行为')}
              items={[
                { id: 'keep', label: '保持窗口' },
                { id: 'minimize', label: '最小化' },
                { id: 'tray', label: '隐藏到托盘' }
              ]}
            />
            <span className="cd-field-help">游戏运行期间直接关闭窗口也会自动缩入托盘，不会强杀正在运行的 Minecraft。</span>
          </div>
        </Section>
        )}

        {show('runtime') && (
        <>
        <Section title="游戏目录与版本隔离" description="CraftDeck 从这个 .minecraft 目录读取和安装实例，并按所选策略隔离各实例的 mods、存档与配置。">
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input
              className="cd-input code"
              style={{ flex: '1 1 220px' }}
              readOnly
              value={settings.minecraftRoot}
              placeholder="尚未选择目录"
              aria-label="游戏目录"
              title={settings.minecraftRoot}
            />
            <Button onClick={() => void pickRoot()}>浏览</Button>
            {api.launcher.discoverRoots && (
              <Button variant="ghost" disabled={discoveringRoots} onClick={() => void runDiscoverRoots()}>
                {discoveringRoots ? '扫描中…' : '自动发现'}
              </Button>
            )}
          </div>
          {discoveredRoots !== null && discoveredRoots.length > 0 && (
            <div className="cd-panel cd-panel--well" style={{ padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: 12, fontWeight: 600 }}>检测到 {discoveredRoots.length} 个已有 .minecraft 目录</span>
                <button type="button" className="cd-text-action" style={{ fontSize: 12, color: 'var(--muted)' }} onClick={() => setDiscoveredRoots(null)}>收起</button>
              </div>
              <div className="cd-rows">
                {discoveredRoots.map((r) => (
                  <div key={r.path} className="cd-row" style={{ minHeight: 40, padding: '6px 0' }}>
                    <div style={{ minWidth: 0 }}>
                      <div className="cd-cell-title truncate" style={{ fontSize: 13 }}>
                        {r.sourceLabel} {r.isCurrent && <Badge tone="accent">当前使用</Badge>}
                      </div>
                      <div className="cd-cell-sub code truncate" title={r.path}>
                        {r.path} · {r.versionCount} 个版本 · {r.saveCount} 个存档
                      </div>
                    </div>
                    {!r.isCurrent && (
                      <Button size="sm" onClick={() => void save({ minecraftRoot: r.path }, `已切换游戏目录至 ${shortPath(r.path, 2)}`)}>
                        使用此目录
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
          <div className="cd-field">
            <span>默认版本隔离策略</span>
            <Segment
              label="版本隔离策略"
              value={settings.versionIsolationMode ?? 'all'}
              onChange={(versionIsolationMode) => void save({ versionIsolationMode }, '版本隔离策略已更新')}
              items={[
                { id: 'all', label: '全部隔离' },
                { id: 'modded', label: '仅模组隔离' },
                { id: 'off', label: '关闭隔离' }
              ]}
            />
            <span className="cd-field-help">
              全部隔离（推荐）：每个实例独立使用 versions/实例名 目录，互不冲突；仅模组隔离：原版共享根目录，模组实例独立；关闭隔离：默认共享 .minecraft 根目录。实例详情页可为单个实例单独覆写。
            </span>
          </div>
          <div className="cd-switch-row" style={{ alignItems: 'center' }}>
            <div>
              <div className="cd-switch-row-title">新建实例默认设为简体中文</div>
              <p className="cd-subline">新下载或接入的实例如果尚未设置语言，自动写入 lang:zh_cn，首次进游戏即中文界面。</p>
            </div>
            <ToggleSwitch
              label="新建实例默认设为简体中文"
              checked={settings.defaultChineseForNewInstances !== false}
              onChange={(next) => void save({ defaultChineseForNewInstances: next }, next ? '已开启新建实例默认简体中文' : '已关闭新建实例默认简体中文')}
            />
          </div>
          <div className="cd-switch-row" style={{ alignItems: 'center' }}>
            <div>
              <div className="cd-switch-row-title">新建实例自动套用全局设置模板</div>
              <p className="cd-subline">在任意实例详情页将 options.txt 存为全局默认模板后，以后新建版本自动同步你的键位与视频设置。</p>
            </div>
            <ToggleSwitch
              label="新建实例自动套用全局设置模板"
              checked={settings.autoApplyOptionsTemplate === true}
              onChange={(next) => void save({ autoApplyOptionsTemplate: next }, next ? '已开启新建实例自动套用默认设置模板' : '已关闭自动套用默认设置模板')}
            />
          </div>
        </Section>

        <Section title="Java 与内存" description="实例没有单独设置时使用这里的值。">
          <div className="cd-field">
            <span>Java</span>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <select
                className="cd-select"
                style={{ flex: '1 1 240px' }}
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
              <Button size="sm" disabled={rescanningJava || installingJavaMajor !== null} onClick={() => void rescanJava()}>
                {rescanningJava ? '扫描中…' : '重新扫描'}
              </Button>
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
              {api.launcher.installJava && ([8, 17, 21] as const).map((major) => {
                const already = javaRuntimes.some((j) => j.version?.major === major);
                return (
                  <Button
                    key={major}
                    size="sm"
                    variant="ghost"
                    disabled={installingJavaMajor !== null}
                    onClick={() => void installOfficialJava(major)}
                  >
                    {installingJavaMajor === major
                      ? `正在下载 Java ${major}…`
                      : already
                        ? `重装 Java ${major}`
                        : `一键下载 Java ${major}`}
                  </Button>
                );
              })}
              {api.launcher.openGraphicsSettings && (
                <Button size="sm" variant="ghost" onClick={() => void openDualGpuHelper()}>
                  切独立显卡（打开图形设置）
                </Button>
              )}
            </div>
            <span className="cd-field-help">
              检测到 {javaRuntimes.length} 个 Java。支持一键下载 Adoptium 官方 JRE（1.16.5 及以下用 Java 8，1.17–1.20.4 用 Java 17，1.20.5+ 用 Java 21）；笔记本帧率低时可点「切独立显卡」复制 javaw.exe 路径并配置高性能 GPU。
            </span>
          </div>
          <div className="cd-field">
            <span>默认最大内存（MB）</span>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <input
                className="cd-input num"
                style={{ width: 160 }}
                inputMode="numeric"
                value={memory}
                onChange={(e) => setMemory(e.target.value)}
                onBlur={commitMemory}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                }}
              />
              {vanillaMemRec && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => void save({ maxMemoryMb: vanillaMemRec.recommendedMaxMb }, `已应用原版推荐内存 ${vanillaMemRec.recommendedMaxMb} MB`)}
                >
                  原版推荐 {vanillaMemRec.recommendedMaxMb} MB
                </Button>
              )}
              {modpackMemRec && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => void save({ maxMemoryMb: modpackMemRec.recommendedMaxMb }, `已应用整合包推荐内存 ${modpackMemRec.recommendedMaxMb} MB`)}
                >
                  整合包推荐 {modpackMemRec.recommendedMaxMb} MB
                </Button>
              )}
            </div>
            {vanillaMemRec && (
              <span className="cd-field-help num">
                本机物理内存约 {Math.round(vanillaMemRec.systemMemoryMb / 1024)} GB，建议单实例上限不超过 {vanillaMemRec.maxAllowedMb} MB。
              </span>
            )}
          </div>
          <div className="cd-field">
            <span>全局额外 JVM 参数（可选）</span>
            <div className="cd-chip-row" style={{ marginBottom: 4 }}>
              {JVM_OPTIMIZATION_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className={`cd-chip ${extraJvmArgs.trim() === preset.args ? 'is-active' : ''}`}
                  title={preset.summary}
                  onClick={() => applyGlobalJvmPreset(preset.id)}
                >
                  {preset.label}
                </button>
              ))}
              {extraJvmArgs.trim() && (
                <button
                  type="button"
                  className="cd-chip"
                  onClick={() => {
                    setExtraJvmArgs('');
                    void save({ extraJvmArgs: '' }, '已清空全局额外 JVM 参数');
                  }}
                >
                  清空
                </button>
              )}
            </div>
            <input
              className="cd-input code"
              placeholder="点击上方预设一键填入，或输入自定义 JVM 参数"
              value={extraJvmArgs}
              onChange={(e) => setExtraJvmArgs(e.target.value)}
              onBlur={() => {
                if (extraJvmArgs.trim() !== (settings.extraJvmArgs ?? '').trim()) {
                  void save({ extraJvmArgs: extraJvmArgs.trim() }, '已更新全局额外 JVM 参数');
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              }}
            />
          </div>
        </Section>

        {api.storage && (
          <Section title="存储空间与清理" description="统计各实例的模组、存档、日志、回收站与备份占用，安全清理冗余文件。">
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <Button size="sm" disabled={scanningStorage || cleaningTarget !== null} onClick={() => void scanStorage()}>
                {scanningStorage ? '扫描中…' : storageReport ? '重新扫描' : '扫描磁盘占用'}
              </Button>
              {storageReport && (
                <span className="muted num" style={{ fontSize: 13 }}>
                  已统计总计 {formatBytes(storageReport.totalBytes)}
                </span>
              )}
            </div>
            {storageReport && (
              <>
                <div className="cd-strip" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }}>
                  <div>
                    <div className="cd-strip-label">模组 / 存档</div>
                    <div className="cd-strip-value num" style={{ fontSize: 15 }}>
                      {formatBytes(storageReport.modsBytes)} / {formatBytes(storageReport.savesBytes)}
                    </div>
                  </div>
                  <div>
                    <div className="cd-strip-label">日志 / 回收站</div>
                    <div className="cd-strip-value num" style={{ fontSize: 15 }}>
                      {formatBytes(storageReport.logsBytes)} / {formatBytes(storageReport.trashBytes)}
                    </div>
                  </div>
                  <div>
                    <div className="cd-strip-label">备份 / 截图</div>
                    <div className="cd-strip-value num" style={{ fontSize: 15 }}>
                      {formatBytes(storageReport.backupsBytes)} / {formatBytes(storageReport.screenshotsBytes)}
                    </div>
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={cleaningTarget !== null || storageReport.trashBytes === 0}
                    onClick={() => void cleanStorage('trash', '清空回收站')}
                  >
                    {cleaningTarget === 'trash' ? '清理中…' : `清空回收站（${formatBytes(storageReport.trashBytes)}）`}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={cleaningTarget !== null || storageReport.logsBytes === 0}
                    onClick={() => void cleanStorage('logs', '清理旧日志')}
                  >
                    {cleaningTarget === 'logs' ? '清理中…' : `清理旧日志（${formatBytes(storageReport.logsBytes)}）`}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={cleaningTarget !== null || storageReport.backupsBytes === 0}
                    onClick={() => void cleanStorage('backups', '清理旧备份')}
                  >
                    {cleaningTarget === 'backups' ? '清理中…' : '清理旧备份（各保留近 3 份）'}
                  </Button>
                </div>
                {storageReport.perInstance.length > 0 && (
                  <div className="cd-rows">
                    {storageReport.perInstance.slice(0, 5).map((item) => (
                      <div key={item.versionId} className="cd-row" style={{ minHeight: 38, padding: '6px 0' }}>
                        <div className="cd-cell-title truncate" style={{ fontSize: 13 }}>{item.versionId}</div>
                        <div className="cd-cell-sub num">
                          共 {formatBytes(item.totalBytes)}（模组 {formatBytes(item.modsBytes)} · 存档 {formatBytes(item.savesBytes)}）
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </Section>
        )}

        <Section title="下载源与网络" description="国内网络建议保持自动，失败时会换另一个源重试；大文件默认支持 2 MB 分片与断点续传。">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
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
            {api.launcher.speedTest && (
              <Button size="sm" variant="ghost" disabled={testingSpeed} onClick={() => void runSpeedTest()}>
                {testingSpeed ? '测速中…' : '一键测速'}
              </Button>
            )}
          </div>
          {speedResults && (
            <div className="cd-strip" style={{ gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }}>
              {speedResults.map((item) => (
                <div key={item.id}>
                  <div className="cd-strip-label" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                    <span>{item.label}</span>
                    <Badge tone={item.ok ? ((item.latencyMs ?? 999) < 250 ? 'accent' : 'neutral') : 'negative'}>
                      {item.ok ? `${item.latencyMs} ms` : (item.error || '不可达')}
                    </Badge>
                  </div>
                  <div className="cd-strip-note">{item.role === 'game' ? '游戏本体与依赖库源' : '模组 / 光影资源源'}</div>
                </div>
              ))}
            </div>
          )}
          <div className="cd-field">
            <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              自定义网络代理（可选）
              {settings.httpProxyUrl ? <Badge tone="accent">已启用</Badge> : <Badge>跟随系统</Badge>}
            </span>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className="cd-input code"
                placeholder="留空默认跟随系统代理 / 游戏加速器，如 http://127.0.0.1:7890"
                value={httpProxyUrl}
                onChange={(e) => setHttpProxyUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    const clean = httpProxyUrl.trim();
                    void save({ httpProxyUrl: clean }, clean ? '自定义网络代理已生效' : '已恢复跟随系统代理');
                  }
                }}
              />
              <Button
                disabled={httpProxyUrl.trim() === (settings.httpProxyUrl ?? '').trim()}
                onClick={() => {
                  const clean = httpProxyUrl.trim();
                  void save({ httpProxyUrl: clean }, clean ? '自定义网络代理已生效' : '已恢复跟随系统代理');
                }}
              >
                保存
              </Button>
              {settings.httpProxyUrl && (
                <Button
                  variant="ghost"
                  onClick={() => {
                    setHttpProxyUrl('');
                    void save({ httpProxyUrl: '' }, '已清除自定义代理，恢复跟随系统');
                  }}
                >
                  清除
                </Button>
              )}
            </div>
            <span className="cd-field-help">
              模组与整合包下载使用 Chromium HTTP/2+QUIC 网络栈，默认自动跟随 Windows 系统代理、PAC 与加速器；如需指定本地端口，支持 http://、https:// 或 socks5://。
            </span>
          </div>
          <div className="cd-field">
            <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              自定义模组下载镜像（可选，仅 HTTPS）
              {settings.contentMirrorUrl ? <Badge tone="accent">优先使用</Badge> : <Badge>默认源</Badge>}
            </span>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className="cd-input code"
                placeholder="例如 https://mirror.example.com（留空使用默认源）"
                value={contentMirrorUrl}
                onChange={(e) => setContentMirrorUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    const clean = contentMirrorUrl.trim();
                    void save({ contentMirrorUrl: clean }, clean ? '自定义模组镜像已保存' : '已恢复默认模组下载源');
                  }
                }}
              />
              <Button
                disabled={contentMirrorUrl.trim() === (settings.contentMirrorUrl ?? '').trim()}
                onClick={() => {
                  const clean = contentMirrorUrl.trim();
                  void save({ contentMirrorUrl: clean }, clean ? '自定义模组镜像已保存' : '已恢复默认模组下载源');
                }}
              >
                保存
              </Button>
              {settings.contentMirrorUrl && (
                <Button
                  variant="ghost"
                  onClick={() => {
                    setContentMirrorUrl('');
                    void save({ contentMirrorUrl: '' }, '已清除自定义模组镜像');
                  }}
                >
                  清除
                </Button>
              )}
            </div>
            <span className="cd-field-help">
              可填自建 Modrinth（/data/...）或 CurseForge（/files/...）HTTPS 反代域名，优先于默认源；不可达时自动回退官方 CDN。
            </span>
          </div>
        </Section>

        {api.launcher.exportConfigBundle && api.launcher.importConfigBundle && (
          <Section title="启动器配置迁移" description="一键备份全局设置、收藏服务器、实例备注/标签/星标与默认 options.txt 模板（不含账号登录凭据），换电脑秒恢复。">
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <Button size="sm" disabled={migratingConfig} onClick={() => void exportConfigBundle()}>
                {migratingConfig ? '处理中…' : '导出配置备份 (.zip)'}
              </Button>
              <Button size="sm" variant="ghost" disabled={migratingConfig} onClick={() => void importConfigBundle()}>
                从备份导入恢复
              </Button>
            </div>
          </Section>
        )}
        </>
        )}

        {show('services') && (
        <>
        <Section title="账号" description="启动游戏时使用的账号。支持离线、微软正版和外置登录。">
          <div className="cd-switch-row" style={{ alignItems: 'center' }}>
            <div style={{ minWidth: 0 }}>
              <div className="cd-cell-title truncate">{active?.profile.name ?? settings.playerName}</div>
              <div className="cd-cell-sub">{providerLabel(active?.provider, active?.serverName)}</div>
            </div>
            <Button onClick={onOpenAccountDrawer}>管理账号</Button>
          </div>
        </Section>

        <Section
          title="外部服务"
          description="可选配置。不填也可使用离线账号、外置登录与 Modrinth 模组下载。"
          testId="settings-integrations-section"
        >
          <div className="cd-field">
            <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              微软登录 Client ID
              {savedMsClientId ? <Badge tone="accent">已配置</Badge> : <Badge>未配置</Badge>}
            </span>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className="cd-input code"
                placeholder="Azure 应用注册的 UUID"
                value={msClientId}
                onChange={(e) => setMsClientId(e.target.value)}
                disabled={savingService}
              />
              <Button disabled={savingService || !msDirty} onClick={() => void saveMicrosoftClientId(msClientId)}>
                保存
              </Button>
              {savedMsClientId && (
                <Button variant="ghost" disabled={savingService} onClick={() => void saveMicrosoftClientId('')}>
                  清除
                </Button>
              )}
            </div>
            <span className="cd-field-help">需在 Azure 启用公共客户端流（Device Code Flow）并通过 Minecraft 登录权限审批。</span>
          </div>

          <div className="cd-field">
            <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              CurseForge API Key
              {cfConfigured ? <Badge tone="accent">已配置</Badge> : <Badge>未配置</Badge>}
            </span>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className="cd-input code"
                type="password"
                placeholder={cfConfigured ? '已加密保存，输入新密钥可覆盖' : '粘贴 CurseForge Studios API Key'}
                value={cfKey}
                onChange={(e) => setCfKey(e.target.value)}
                disabled={savingService || !secureStorageOk}
              />
              <Button disabled={savingService || !cfKey.trim() || !secureStorageOk} onClick={() => void saveCurseForgeKey(cfKey.trim())}>
                保存
              </Button>
              {cfConfigured && (
                <Button variant="ghost" disabled={savingService} onClick={() => void saveCurseForgeKey(null)}>
                  清除
                </Button>
              )}
            </div>
            <span className="cd-field-help">
              {secureStorageOk
                ? 'CurseForge 默认通过国内镜像免密钥可用；仅在镜像波动需回退官方接口时才需要填写，使用系统凭据库加密保存。'
                : '当前系统安全存储不可用，无法保存 API Key；可直接使用默认镜像或 Modrinth。'}
            </span>
          </div>
        </Section>
        </>
        )}

        {show('about') && (
        <>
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
          <div className="cd-switch-row" style={{ alignItems: 'center', paddingBottom: 10, borderBottom: '1px solid var(--border)', flexWrap: 'wrap', gap: 10 }}>
            <div style={{ minWidth: 0, flex: '1 1 240px' }}>
              <div className="cd-switch-row-title">
                启动器版本检查
                {updateInfo?.hasUpdate ? (
                  <Badge tone="accent">新版本 v{updateInfo.latestVersion}</Badge>
                ) : (
                  <Badge>v{updateInfo?.currentVersion ?? '0.1.0'}</Badge>
                )}
              </div>
              <p className="cd-subline">
                {updateDownload?.status === 'downloading'
                  ? `正在下载 v${updateDownload.version ?? updateInfo?.latestVersion ?? ''}：${formatBytes(updateDownload.downloadedBytes)}${updateDownload.totalBytes ? ` / ${formatBytes(updateDownload.totalBytes)}（${updateDownload.percent}%）` : ''}`
                  : updateDownload?.status === 'ready'
                    ? `v${updateDownload.version ?? updateInfo?.latestVersion ?? ''} 安装包已下载并校验通过，点击右侧立即升级。`
                    : updateInfo?.hasUpdate
                      ? `发现新版 ${updateInfo.releaseName || `v${updateInfo.latestVersion}`}，支持应用内直接下载并唤起安装器升级。`
                      : '启动时自动静默检查 GitHub Releases 新版本。'}
              </p>
              {updateDownload?.status === 'downloading' && (
                <div className="cd-meter" style={{ marginTop: 8 }}>
                  <div className="cd-meter-fill" style={{ width: `${Math.max(3, updateDownload.percent)}%` }} />
                </div>
              )}
              {updateDownload?.status === 'error' && updateDownload.error && (
                <p className="cd-cell-sub" style={{ color: 'var(--negative)', margin: '4px 0 0' }}>
                  {updateDownload.error}
                </p>
              )}
            </div>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flex: 'none', flexWrap: 'wrap' }}>
              {updateDownload?.status === 'ready' && onInstallUpdate ? (
                <Button size="sm" variant="accent" onClick={() => void onInstallUpdate()}>
                  立即安装并重启更新
                </Button>
              ) : updateDownload?.status === 'downloading' && onCancelUpdateDownload ? (
                <Button size="sm" variant="ghost" onClick={() => void onCancelUpdateDownload()}>
                  取消下载
                </Button>
              ) : updateInfo?.hasUpdate && (
                <>
                  {onDownloadUpdate && api.updater?.download && (
                    <Button size="sm" variant="accent" onClick={() => void onDownloadUpdate()}>
                      应用内下载新版
                    </Button>
                  )}
                  {updateInfo.downloadUrl && (
                    <Button size="sm" variant="ghost" onClick={() => void api.openExternalHttps(updateInfo.downloadUrl!)}>
                      浏览器打开
                    </Button>
                  )}
                </>
              )}
              {onCheckUpdates && (
                <Button
                  size="sm"
                  disabled={checkingUpdate || updateDownload?.status === 'downloading'}
                  onClick={async () => {
                    setCheckingUpdate(true);
                    try { await onCheckUpdates(); } finally { setCheckingUpdate(false); }
                  }}
                >
                  {checkingUpdate ? '检查中…' : '检查更新'}
                </Button>
              )}
              <ToggleSwitch
                label="启动时自动检查更新"
                checked={settings.autoCheckUpdates !== false}
                onChange={(next) => void save({ autoCheckUpdates: next }, next ? '已开启自动检查更新' : '已关闭自动检查更新')}
              />
            </div>
          </div>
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
        </>
        )}
      </div>
    </div>
  );
}
