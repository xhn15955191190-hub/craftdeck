import React, { useCallback, useEffect, useState } from 'react';
import {
  Archive,
  ArrowsClockwise,
  FolderOpen,
  Package,
  Play,
  Plus,
  SlidersHorizontal,
  Stop,
  TerminalWindow
} from '@phosphor-icons/react';
import type { LauncherAccountCatalog } from '../../../../../src/desktop/launcherAccountSchemas.js';
import type { InstanceMetadata } from '../../../../../src/launcher/instanceMetadata.js';
import type { JavaRuntimeInfo } from '../../../../../src/launcher/javaRuntimeManager.js';
import type {
  LauncherSettings,
  LauncherVersionInfo,
  MinecraftLauncherSnapshot
} from '../../../../../src/launcher/launcherSchemas.js';
import type {
  PreLaunchHealthCheckItem,
  PreLaunchHealthCheckResult
} from '../../../../../src/launcher/preLaunchHealthCheck.js';
import type { LocalCrashAnalysis } from '../../../../../src/launcher/crashAnalyzer.js';
import type { LiveProcessMetrics } from '../../../../../src/launcher/processMetrics.js';
import type { FavoriteServer, ServerPingResult } from '../../../../../src/launcher/serverListManager.js';
import type { DiscoveredMinecraftRoot } from '../../../../../src/launcher/launcherDiscovery.js';
import type { CraftDeckApi, ModListEntry, NavTabId, SaveEntry } from '../api/launcherApi.js';
import { Badge, Button, Dot, EmptyState, Segment, ToggleSwitch, type Tone } from '../components/UiPrimitives.js';
import { formatErrorMessage } from '../errors.js';
import { formatBytes, formatClock, formatGameMode, formatLastPlayed, formatMb, formatPlaytime, loaderLabel, shortPath, supportsQuickPlayWorld } from '../format.js';
import type { DetailTab } from './InstanceDetailView.js';

type ReadinessCell = {
  key: string;
  label: string;
  value: string;
  note: string;
  tone: Tone;
  actionLabel?: string;
  onClick?: () => void;
};

function worst(items: PreLaunchHealthCheckItem[]): PreLaunchHealthCheckItem | undefined {
  return items.find((i) => i.severity === 'error') ?? items.find((i) => i.severity === 'warning');
}

function toneOf(item: PreLaunchHealthCheckItem | undefined): Tone {
  if (!item) return 'accent';
  return item.severity === 'error' ? 'negative' : item.severity === 'warning' ? 'warning' : 'accent';
}

export function HomeView({
  api,
  settings,
  instances,
  launchStatus,
  healthCheck,
  accounts,
  javaRuntimes = [],
  metadata = {},
  covers = {},
  onSelectInstance,
  onNavigate,
  onOpenInstanceDetail,
  onPickRoot,
  onSelectRootPath,
  onOpenAccountDrawer,
  onOpenLiveLogs,
  onNotify,
  onRefresh
}: {
  api: CraftDeckApi;
  settings: LauncherSettings;
  instances: LauncherVersionInfo[];
  launchStatus: MinecraftLauncherSnapshot;
  healthCheck: PreLaunchHealthCheckResult | null;
  accounts?: LauncherAccountCatalog | null;
  javaRuntimes?: JavaRuntimeInfo[];
  metadata?: Record<string, InstanceMetadata>;
  covers?: Record<string, string>;
  onSelectInstance: (versionId: string) => Promise<void>;
  onNavigate: (tab: NavTabId) => void;
  onOpenInstanceDetail: (versionId: string, initialTab?: DetailTab, autoBisect?: boolean) => void;
  onPickRoot?: () => void;
  onSelectRootPath?: (dir: string) => Promise<void>;
  onOpenAccountDrawer?: () => void;
  onOpenLiveLogs?: () => void;
  onNotify: (msg: string) => void;
  onRefresh: () => Promise<void>;
}) {
  const [starting, setStarting] = useState(false);
  const [backingUp, setBackingUp] = useState(false);
  const [previewKind, setPreviewKind] = useState<'mods' | 'saves'>('mods');
  const [mods, setMods] = useState<ModListEntry[]>([]);
  const [saves, setSaves] = useState<SaveEntry[]>([]);
  const [togglingMod, setTogglingMod] = useState<string | null>(null);
  const [servers, setServers] = useState<FavoriteServer[]>([]);
  const [pings, setPings] = useState<Record<string, ServerPingResult>>({});
  const [pinging, setPinging] = useState(false);
  const [addServerOpen, setAddServerOpen] = useState(false);
  const [newServerName, setNewServerName] = useState('');
  const [newServerAddr, setNewServerAddr] = useState('');
  const [discoveredRoots, setDiscoveredRoots] = useState<DiscoveredMinecraftRoot[]>([]);
  const [crashHint, setCrashHint] = useState<LocalCrashAnalysis | null>(null);
  const [disablingSuspect, setDisablingSuspect] = useState(false);
  const [installingJava, setInstallingJava] = useState(false);
  const [procStats, setProcStats] = useState<LiveProcessMetrics | null>(null);

  const selected = instances.find((item) => item.versionId === settings.selectedVersionId) ?? instances[0];
  const isRunning = launchStatus.status === 'running';

  useEffect(() => {
    if (!isRunning || !api.launcher.processStats) {
      setProcStats(null);
      return;
    }
    let live = true;
    const poll = () => {
      void api.launcher.processStats?.()
        .then((stats) => { if (live) setProcStats(stats); })
        .catch(() => undefined);
    };
    poll();
    const timer = setInterval(poll, 4_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [api, isRunning, launchStatus.pid]);

  useEffect(() => {
    if (launchStatus.status !== 'error' || !selected || !settings.minecraftRoot) {
      setCrashHint(null);
      return;
    }
    let live = true;
    const versionId = launchStatus.versionId || selected.versionId;
    void api.launcher.analyzeCrash({ minecraftRoot: settings.minecraftRoot, versionId, kind: 'latest-log' })
      .then((res) => { if (live) setCrashHint(res); })
      .catch(() => { if (live) setCrashHint(null); });
    return () => { live = false; };
  }, [api, launchStatus.status, launchStatus.versionId, selected, settings.minecraftRoot]);

  useEffect(() => {
    if (selected || !api.launcher.discoverRoots) {
      setDiscoveredRoots([]);
      return;
    }
    let live = true;
    void api.launcher.discoverRoots({ currentRoot: settings.minecraftRoot })
      .then((list) => {
        if (live) setDiscoveredRoots(list.filter((r) => !r.isCurrent && r.versionCount > 0));
      })
      .catch(() => undefined);
    return () => { live = false; };
  }, [api, selected, settings.minecraftRoot]);
  const activeAccount = accounts?.activeAccountId
    ? accounts.accounts.find((a) => a.id === accounts.activeAccountId)
    : undefined;

  const pingAllServers = useCallback(async (list: FavoriteServer[]) => {
    if (!api.servers || !list.length) return;
    setPinging(true);
    try {
      const entries = await Promise.all(
        list.map(async (srv) => [srv.id, await api.servers!.ping({ host: srv.host, port: srv.port })] as const)
      );
      setPings(Object.fromEntries(entries));
    } finally {
      setPinging(false);
    }
  }, [api]);

  useEffect(() => {
    if (!api.servers) return;
    let live = true;
    void api.servers.list().then((list) => {
      if (!live) return;
      setServers(list);
      if (list.length > 0) void pingAllServers(list);
    }).catch(() => undefined);
    return () => { live = false; };
  }, [api, pingAllServers]);

  useEffect(() => {
    if (!selected || !settings.minecraftRoot) {
      setMods([]);
      setSaves([]);
      return;
    }
    let live = true;
    const req = { minecraftRoot: settings.minecraftRoot, versionId: selected.versionId };
    void Promise.all([
      api.instances.listMods(req).then((r) => r.mods).catch(() => [] as ModListEntry[]),
      api.instances.listSaves(req).catch(() => [] as SaveEntry[])
    ]).then(([m, s]) => {
      if (!live) return;
      setMods(m);
      setSaves(s);
      if (selected.loaderType === 'vanilla' && m.length === 0 && s.length > 0) {
        setPreviewKind('saves');
      }
    });
    return () => { live = false; };
  }, [api, selected, settings.minecraftRoot]);

  if (!selected) {
    const detectedJavaCount = javaRuntimes.filter((j) => j.exists).length;
    return (
      <div className="cd-view" data-testid="view-home">
        <div className="cd-title-row">
          <div>
            <h1 className="cd-title">开始使用 CraftDeck</h1>
            <p className="cd-subline">当前游戏目录里还没有可启动的实例。装好一个版本，或指向已有目录即可开玩。</p>
          </div>
        </div>

        <section aria-labelledby="onboarding-ready-title" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <h2 className="cd-section-title" id="onboarding-ready-title">环境状态</h2>
          <div className="cd-strip" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }} data-testid="home-onboarding">
            <div>
              <div className="cd-strip-label" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Dot tone={settings.minecraftRoot ? 'accent' : 'warning'} />
                游戏目录
              </div>
              <div className="cd-strip-value truncate" style={{ fontSize: 'var(--fs-section)' }} title={settings.minecraftRoot}>
                {shortPath(settings.minecraftRoot, 2) || '未设置'}
              </div>
              <div className="cd-strip-note">新安装的实例会放在这里</div>
              {onPickRoot && (
                <button type="button" className="cd-text-action" style={{ marginTop: 8 }} onClick={onPickRoot}>
                  更换目录
                </button>
              )}
            </div>
            <div>
              <div className="cd-strip-label" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Dot tone={detectedJavaCount > 0 ? 'accent' : 'warning'} />
                Java 环境
              </div>
              <div className="cd-strip-value truncate" style={{ fontSize: 'var(--fs-section)' }}>
                {detectedJavaCount > 0 ? `检测到 ${detectedJavaCount} 个` : '自动按需下载'}
              </div>
              <div className="cd-strip-note">
                {detectedJavaCount > 0 ? '安装与启动时会自动匹配合适版本' : '安装游戏版本时会自动下载对应 Java'}
              </div>
            </div>
            <div>
              <div className="cd-strip-label" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Dot tone="accent" />
                游戏账号
              </div>
              <div className="cd-strip-value truncate" style={{ fontSize: 'var(--fs-section)' }}>
                {activeAccount?.profile.name ?? settings.playerName}
              </div>
              <div className="cd-strip-note">支持离线、微软正版与外置登录</div>
              {onOpenAccountDrawer && (
                <button type="button" className="cd-text-action" style={{ marginTop: 8 }} onClick={onOpenAccountDrawer}>
                  切换或登录账号
                </button>
              )}
            </div>
          </div>
        </section>

        {discoveredRoots.length > 0 && onSelectRootPath && (
          <section className="cd-panel" aria-label="自动发现已有游戏目录" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="cd-panel-head" style={{ margin: 0 }}>
              <div>
                <h2 className="cd-section-title">发现电脑上已有的 Minecraft 目录</h2>
                <p className="cd-subline" style={{ margin: '2px 0 0' }}>检测到官方启动器 / HMCL / PCL2 的游戏目录，一键接入即可继续游玩现有版本与存档。</p>
              </div>
            </div>
            <div className="cd-rows">
              {discoveredRoots.map((r) => (
                <div key={r.path} className="cd-row">
                  <div style={{ minWidth: 0 }}>
                    <div className="cd-cell-title truncate">{r.sourceLabel}</div>
                    <div className="cd-cell-sub code truncate" title={r.path}>
                      {r.path} · {r.versionCount} 个版本 · {r.saveCount} 个存档
                    </div>
                  </div>
                  <Button size="sm" variant="accent" onClick={() => void onSelectRootPath(r.path)}>
                    使用此目录
                  </Button>
                </div>
              ))}
            </div>
          </section>
        )}

        <EmptyState
          title="安装第一个游戏版本"
          description="选择 Minecraft 版本和加载器（原版 / Fabric / Forge / NeoForge），CraftDeck 会自动下载游戏本体、依赖库与适配的 Java。"
          action={
            <div className="cd-actions">
              <Button variant="accent" onClick={() => onNavigate('download')}>前往下载</Button>
              <Button onClick={() => (onPickRoot ? onPickRoot() : onNavigate('settings'))}>使用已有 .minecraft 目录</Button>
            </div>
          }
        />
      </div>
    );
  }

  const meta = metadata[selected.versionId];
  const selectedName = meta?.displayName?.trim() || selected.versionName || selected.versionId;
  const items = healthCheck?.items ?? [];
  const javaExistsItem = items.find((i) => i.id === 'java_exists');
  const javaVersionItem = items.find((i) => i.id === 'java_version');
  const javaItems = items.filter((i) => i.id === 'java_exists' || i.id === 'java_version');
  const fileItems = items.filter((i) => i.id === 'version_jar' || i.id === 'libraries' || i.id === 'assets');
  const jvmItems = items.filter((i) => i.id === 'jvm_args' || i.id === 'data_writable' || i.id === 'logs_writable');
  const missingCount = selected.missing.length;

  const maxMemory = meta?.customMaxMemoryMb ?? settings.maxMemoryMb;
  const javaWorst = worst(javaItems);
  const fileWorst = worst(fileItems);
  const jvmWorst = worst(jvmItems);

  const hasConfiguredJava = Boolean(settings.javaPath || meta?.customJavaPath);
  const javaReadyFromHealth = javaExistsItem ? javaExistsItem.ok : false;
  const javaValue =
    !healthCheck
      ? '检查中'
      : javaExistsItem?.severity === 'error'
        ? '不可用'
        : javaVersionItem?.severity === 'error'
          ? '版本过低'
          : javaVersionItem?.severity === 'warning'
            ? '版本不建议'
            : javaReadyFromHealth
              ? (hasConfiguredJava ? '已就绪' : '自动匹配')
              : '未设置';
  const javaTone: Tone = !healthCheck ? 'neutral' : javaWorst ? toneOf(javaWorst) : javaReadyFromHealth ? 'accent' : 'warning';

  const inferJavaMajorFromMcVersion = (mcVer: string): 8 | 17 | 21 => {
    const m = mcVer.match(/^1\.(\d+)(?:\.(\d+))?/);
    if (!m) return 21;
    const minor = Number(m[1]);
    const patch = Number(m[2] ?? 0);
    if (minor <= 16) return 8;
    if (minor < 20 || (minor === 20 && patch <= 4)) return 17;
    return 21;
  };

  const neededJavaMajor: 8 | 17 | 21 =
    selected.requiredJavaMajor === 8 || selected.requiredJavaMajor === 17 || selected.requiredJavaMajor === 21
      ? selected.requiredJavaMajor
      : selected.requiredJavaMajor
        ? (selected.requiredJavaMajor <= 8 ? 8 : selected.requiredJavaMajor <= 17 ? 17 : 21)
        : inferJavaMajorFromMcVersion(selected.minecraftVersion);

  async function quickInstallJava() {
    if (!api.launcher.installJava || installingJava) return;
    setInstallingJava(true);
    onNotify(`正在一键下载官方 Java ${neededJavaMajor}，请稍候…`);
    try {
      const res = await api.launcher.installJava({ major: neededJavaMajor });
      // Clear any incompatible pinned javaPath / customJavaPath so auto-match immediately picks the newly installed JRE
      if (meta?.customJavaPath) {
        await api.instances.updateMetadata({ versionId: selected.versionId, patch: { customJavaPath: '' } }).catch(() => undefined);
      }
      if (settings.javaPath) {
        await api.settings.save({ ...settings, javaPath: '' }).catch(() => undefined);
      }
      await api.launcher.scanJava({ forceRefresh: true });
      await onRefresh();
      onNotify(`Java ${res.major} 已安装并设为自动匹配，现在可以启动游戏`);
    } catch (error) {
      onNotify(formatErrorMessage(error, `下载 Java ${neededJavaMajor} 失败`));
    } finally {
      setInstallingJava(false);
    }
  }

  const cells: ReadinessCell[] = [
    {
      key: 'java',
      label: 'Java 运行时',
      value: installingJava ? `下载 Java ${neededJavaMajor}…` : javaValue,
      note: javaWorst ? javaWorst.detail : javaVersionItem?.detail || '满足当前实例要求',
      tone: javaTone,
      actionLabel:
        javaTone === 'negative' && api.launcher.installJava && neededJavaMajor
          ? (installingJava ? '下载中' : `一键安装 Java ${neededJavaMajor}`)
          : javaTone === 'negative' || javaTone === 'warning'
            ? '调整'
            : undefined,
      onClick: () => {
        if (javaTone === 'negative' && api.launcher.installJava && neededJavaMajor) {
          void quickInstallJava();
        } else {
          onNavigate('settings');
        }
      }
    },
    {
      key: 'files',
      label: '游戏文件',
      value: missingCount > 0 ? `缺少 ${missingCount} 个` : fileWorst?.severity === 'error' ? '不完整' : '校验完整',
      note: missingCount > 0 || fileWorst ? '点击进入诊断补全文件' : '本体、依赖库与资源完整',
      tone: missingCount > 0 ? 'negative' : toneOf(fileWorst),
      actionLabel: missingCount > 0 || fileWorst?.severity === 'error' ? '补全' : undefined,
      onClick: () => onOpenInstanceDetail(selected.versionId, 'diagnostics')
    },
    {
      key: 'account',
      label: '当前账号',
      value: activeAccount?.profile.name ?? settings.playerName,
      note: activeAccount
        ? activeAccount.provider === 'microsoft' ? '微软正版' : activeAccount.provider === 'authlib' ? activeAccount.serverName ?? '外置登录' : '离线模式'
        : '离线模式',
      tone: activeAccount?.status === 'needs_login' ? 'warning' : 'accent',
      actionLabel: activeAccount?.status === 'needs_login' ? '重新登录' : undefined,
      onClick: onOpenAccountDrawer
    },
    {
      key: 'memory',
      label: '内存上限',
      value: formatMb(maxMemory),
      note: jvmWorst ? jvmWorst.detail : meta?.customMaxMemoryMb ? '实例单独配置' : '沿用全局配置',
      tone: toneOf(jvmWorst),
      onClick: () => onOpenInstanceDetail(selected.versionId, 'overview')
    }
  ];

  const blocked = cells.some((c) => c.tone === 'negative');
  const blockerCount = cells.filter((c) => c.tone === 'negative').length;
  const warningCount = cells.filter((c) => c.tone === 'warning').length;
  void onSelectInstance;

  async function handleLaunch(target?: FavoriteServer | { worldName: string; worldLabel: string }) {
    const isWorld = Boolean(target && 'worldName' in target);
    const server = target && !('worldName' in target) ? target : undefined;
    const world = isWorld ? (target as { worldName: string; worldLabel: string }) : undefined;

    if (!target && isRunning) {
      await api.launcher.stop();
      onNotify('已请求结束游戏进程');
      await onRefresh();
      return;
    }
    if (isRunning) {
      onNotify('游戏正在运行，请先结束当前游戏进程再直连启动');
      return;
    }
    setStarting(true);
    try {
      const targetVersionId = server?.preferredVersionId && instances.some((i) => i.versionId === server.preferredVersionId)
        ? server.preferredVersionId
        : selected.versionId;
      const res = await api.launcher.start({
        minecraftRoot: settings.minecraftRoot,
        javaPath: settings.javaPath,
        versionId: targetVersionId,
        ...(server ? { serverHost: server.host, serverPort: server.port } : {}),
        ...(world ? { worldName: world.worldName } : {})
      });
      onNotify(
        res.started
          ? server
            ? `正在启动 ${selectedName} 并直连 ${server.name}`
            : world
              ? `正在启动 ${selectedName} 并直接进入世界「${world.worldLabel}」`
              : `正在启动 ${selectedName}`
          : res.reason || '没有启动成功，请检查 Java 和游戏文件'
      );
      await onRefresh();
    } catch (error) {
      onNotify(formatErrorMessage(error, '启动失败'));
    } finally {
      setStarting(false);
    }
  }

  async function importServersFromCurrent() {
    if (!api.servers?.importFromInstance) return;
    try {
      const res = await api.servers.importFromInstance({ minecraftRoot: settings.minecraftRoot, versionId: selected.versionId });
      setServers(res.servers);
      if (res.importedCount > 0) {
        onNotify(`已从当前实例 servers.dat 导入 ${res.importedCount} 个服务器`);
        void pingAllServers(res.servers);
      } else if (res.foundCount > 0) {
        onNotify('当前实例 servers.dat 中的服务器已在收藏列表中');
      } else {
        onNotify('当前实例尚未在游戏内添加服务器（未找到 servers.dat）');
      }
    } catch (error) {
      onNotify(formatErrorMessage(error, '读取 servers.dat 失败'));
    }
  }

  async function syncServersToCurrent() {
    if (!api.servers?.syncToInstance) return;
    try {
      const res = await api.servers.syncToInstance({ minecraftRoot: settings.minecraftRoot, versionId: selected.versionId });
      onNotify(
        res.addedCount > 0
          ? `已将 ${res.addedCount} 个收藏服务器写入当前实例 servers.dat`
          : `当前实例 servers.dat 已包含全部收藏服务器（共 ${res.totalCount} 个）`
      );
    } catch (error) {
      onNotify(formatErrorMessage(error, '写入 servers.dat 失败'));
    }
  }

  async function disableSuspectedMod(fileName: string) {
    setDisablingSuspect(true);
    try {
      const targetVersionId = launchStatus.versionId || selected.versionId;
      await api.instances.toggleMod({
        minecraftRoot: settings.minecraftRoot,
        versionId: targetVersionId,
        fileName,
        enabled: false
      });
      setCrashHint((prev) => prev
        ? { ...prev, suspectedMods: prev.suspectedMods?.filter((m) => m.fileName !== fileName) }
        : prev);
      onNotify(`已停用嫌疑模组 ${fileName}，现在可尝试重新启动游戏`);
      await onRefresh();
    } catch (error) {
      onNotify(formatErrorMessage(error, '停用模组失败'));
    } finally {
      setDisablingSuspect(false);
    }
  }

  async function submitNewServer(e: React.FormEvent) {
    e.preventDefault();
    if (!api.servers) return;
    try {
      const next = await api.servers.upsert({
        name: newServerName.trim() || newServerAddr.trim(),
        address: newServerAddr.trim()
      });
      setServers(next);
      setNewServerName('');
      setNewServerAddr('');
      setAddServerOpen(false);
      onNotify('已收藏服务器');
      void pingAllServers(next);
    } catch (error) {
      onNotify(formatErrorMessage(error, '添加服务器失败'));
    }
  }

  async function deleteServer(id: string) {
    if (!api.servers) return;
    try {
      const next = await api.servers.remove({ id });
      setServers(next);
    } catch (error) {
      onNotify(formatErrorMessage(error, '移除服务器失败'));
    }
  }

  async function openDir(fn: () => Promise<string>, fallback: string) {
    try {
      const errMsg = await fn();
      if (errMsg) onNotify(errMsg);
    } catch (error) {
      onNotify(formatErrorMessage(error, fallback));
    }
  }

  async function toggleModInline(mod: ModListEntry) {
    setTogglingMod(mod.fileName);
    try {
      const req = { minecraftRoot: settings.minecraftRoot, versionId: selected.versionId };
      await api.instances.toggleMod({ ...req, fileName: mod.fileName, enabled: !mod.enabled });
      const refreshed = await api.instances.listMods(req);
      setMods(refreshed.mods);
    } catch (error) {
      onNotify(formatErrorMessage(error, '切换模组状态失败'));
    } finally {
      setTogglingMod(null);
    }
  }

  async function backupSelected() {
    setBackingUp(true);
    try {
      const res = await api.instances.backup({ minecraftRoot: settings.minecraftRoot, versionId: selected.versionId });
      onNotify(`已备份到 ${shortPath(res.backupPath, 2)}`);
    } catch (error) {
      onNotify(formatErrorMessage(error, '备份失败'));
    } finally {
      setBackingUp(false);
    }
  }

  const enabledModCount = mods.filter((m) => m.enabled).length;
  const req = { minecraftRoot: settings.minecraftRoot, versionId: selected.versionId };
  const finding = isRunning
    ? `游戏运行中（${formatClock(launchStatus.startedAt)} 启动 · PID ${launchStatus.pid ?? '—'}）`
    : blocked
      ? `有 ${blockerCount} 项需要处理后才能启动`
      : warningCount > 0
        ? `有 ${warningCount} 项提醒，仍可尝试启动`
        : '启动前检查已全部通过';

  return (
    <div className="cd-view" data-testid="view-home">
      <section className="cd-cockpit" aria-label="启动台">
        <div className="cd-cockpit-main">
          <div className="cd-cockpit-id">
            {covers[selected.versionId] ? (
              <img
                src={covers[selected.versionId]}
                alt={selectedName}
                className="cd-cockpit-icon"
                style={{ objectFit: 'cover', padding: 0 }}
              />
            ) : (
              <div className="cd-cockpit-icon" aria-hidden="true">
                {selectedName.slice(0, 1).toUpperCase()}
              </div>
            )}
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <h1 className="cd-title truncate">{selectedName}</h1>
                <Badge tone="accent">{loaderLabel(selected.loaderType)}</Badge>
                <Badge>{selected.minecraftVersion}</Badge>
              </div>
              <p className="cd-subline num">
                上次游玩 {formatLastPlayed(meta?.lastPlayedAt)}
                {formatPlaytime(meta?.totalPlaytimeSeconds) ? ` · 已玩 ${formatPlaytime(meta?.totalPlaytimeSeconds)}` : ''}
                {' · '}{finding}
              </p>
              {meta?.notes?.trim() && (
                <p className="cd-cell-sub truncate" style={{ margin: '2px 0 0' }} title={meta.notes}>
                  备注：{meta.notes}
                </p>
              )}
            </div>
          </div>

          <div className="cd-cockpit-actions">
            <Button
              size="lg"
              variant="secondary"
              onClick={() => onOpenInstanceDetail(selected.versionId, 'overview')}
            >
              <SlidersHorizontal size={15} />
              <span>实例设置</span>
            </Button>
            <Button
              variant={isRunning ? 'secondary' : 'accent'}
              size="lg"
              data-testid="home-launch-btn"
              disabled={starting || (!isRunning && blocked)}
              onClick={() => void handleLaunch()}
              style={{ minWidth: 148, height: 42 }}
            >
              {isRunning ? <Stop size={16} weight="fill" /> : <Play size={16} weight="fill" />}
              <span>{isRunning ? '结束游戏' : starting ? '准备中…' : '启动游戏'}</span>
            </Button>
          </div>
        </div>

        {(isRunning || launchStatus.status === 'error') && (
          <div className={`cd-status-banner ${launchStatus.status === 'error' ? 'cd-status-banner--error' : ''}`} role="status" style={{ flexWrap: 'wrap', gap: 10 }}>
            <div style={{ minWidth: 0, flex: '1 1 260px' }}>
              <strong>{isRunning ? '游戏正在运行' : '上次游戏异常退出'}</strong>
              <span style={{ marginLeft: 10, fontSize: 13 }} className="num">
                {isRunning
                  ? `实例 ${launchStatus.versionId ?? selectedName} · 启动于 ${formatClock(launchStatus.startedAt)}${procStats?.uptimeSeconds !== undefined ? ` · 已运行 ${formatPlaytime(procStats.uptimeSeconds) || '< 1 分钟'}` : ''}${procStats?.memoryMb ? ` · 内存 ${(procStats.memoryMb / 1024).toFixed(2)} GB / ${(maxMemory / 1024).toFixed(1)} GB` : ` · PID ${launchStatus.pid ?? '—'}`}`
                  : (crashHint?.summary || launchStatus.lastError || (launchStatus.exitCode != null ? `退出代码 ${launchStatus.exitCode}` : '请查看崩溃日志'))}
              </span>
              {!isRunning && crashHint?.suspectedMods?.[0] && (
                <div style={{ fontSize: 12, marginTop: 4 }}>
                  嫌疑模组：<strong className="code">{crashHint.suspectedMods[0].fileName}</strong>（{crashHint.suspectedMods[0].reason}）
                </div>
              )}
            </div>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flex: 'none' }}>
              {!isRunning && crashHint?.suspectedMods?.[0] && (
                <Button
                  size="sm"
                  variant="danger"
                  disabled={disablingSuspect}
                  onClick={() => void disableSuspectedMod(crashHint.suspectedMods![0]!.fileName)}
                >
                  {disablingSuspect ? '停用中…' : '一键停用该模组'}
                </Button>
              )}
              {!isRunning && launchStatus.status === 'error' && !crashHint?.suspectedMods?.[0] && enabledModCount >= 2 && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => onOpenInstanceDetail(selected.versionId, 'content', true)}
                >
                  模组二分排查
                </Button>
              )}
              <Button
                size="sm"
                variant={launchStatus.status === 'error' ? 'primary' : 'secondary'}
                onClick={() => (launchStatus.status === 'error'
                  ? onOpenInstanceDetail(selected.versionId, 'diagnostics')
                  : onOpenLiveLogs ? onOpenLiveLogs() : onOpenInstanceDetail(selected.versionId, 'diagnostics'))}
              >
                {launchStatus.status === 'error' ? '分析崩溃原因' : '查看实时日志'}
              </Button>
            </div>
          </div>
        )}

        <div className="cd-readiness-bar" data-testid="home-readiness">
          {cells.map((cell) => {
            const inner = (
              <>
                <div className="cd-readiness-top">
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Dot tone={cell.tone} />
                    {cell.label}
                  </span>
                  {cell.actionLabel && (
                    <span style={{ color: 'var(--accent)', fontWeight: 500 }}>{cell.actionLabel}</span>
                  )}
                </div>
                <div className="cd-readiness-val truncate num" style={cell.tone === 'negative' ? { color: 'var(--negative)' } : undefined}>
                  {cell.value}
                </div>
                <div className="cd-cell-sub truncate" title={cell.note}>{cell.note}</div>
              </>
            );
            return cell.onClick ? (
              <button key={cell.key} type="button" className="cd-readiness-cell" onClick={cell.onClick}>
                {inner}
              </button>
            ) : (
              <div key={cell.key} className="cd-readiness-cell">{inner}</div>
            );
          })}
        </div>
      </section>

      <div className="cd-grid-wide">
        <section className="cd-panel" aria-labelledby="home-content-title">
          <div className="cd-panel-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <h2 className="cd-section-title" id="home-content-title">当前实例内容</h2>
              <Segment
                label="预览类型"
                value={previewKind}
                onChange={setPreviewKind}
                items={[
                  { id: 'mods', label: `模组 ${mods.length}` },
                  { id: 'saves', label: `存档 ${saves.length}` }
                ]}
              />
            </div>
            <button
              type="button"
              className="cd-text-action"
              onClick={() => onOpenInstanceDetail(selected.versionId, previewKind === 'mods' ? 'content' : 'saves')}
            >
              管理全部
            </button>
          </div>

          {previewKind === 'mods' ? (
            mods.length === 0 ? (
              <div className="cd-empty" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                <span>
                  {selected.loaderType === 'vanilla'
                    ? '原版实例不加载模组；如需体验模组，可在下载页安装 Fabric / Forge / NeoForge 版本。'
                    : '这个实例还没有安装模组。'}
                </span>
                <Button size="sm" variant="primary" onClick={() => onNavigate('download')}>
                  去下载
                </Button>
              </div>
            ) : (
              <>
                <div className="cd-rows">
                  {mods.slice(0, 5).map((m) => {
                    const primaryMeta = m.metadata?.mods?.[0];
                    const rawName = primaryMeta?.displayName?.trim() || m.name || m.guessedName || m.fileName;
                    const zhTitle = m.chineseTitle?.trim();
                    const showEnglishBeside = Boolean(zhTitle && !zhTitle.toLowerCase().includes(rawName.toLowerCase()));
                    const displayTitle = zhTitle || rawName;
                    const version = primaryMeta?.version?.trim() || m.version || m.guessedVersion;
                    return (
                      <div key={m.fileName} className="cd-row">
                        <div style={{ minWidth: 0 }}>
                          <div className="cd-cell-title truncate" style={m.enabled ? undefined : { color: 'var(--muted)' }} title={m.chineseDescription || rawName}>
                            {displayTitle}
                            {showEnglishBeside && (
                              <span className="muted" style={{ fontWeight: 400, fontSize: 12, marginLeft: 6 }}>{rawName}</span>
                            )}
                          </div>
                          <div className="cd-cell-sub truncate num" title={m.chineseDescription || undefined}>
                            {version ? `${version} · ` : ''}{formatBytes(m.sizeBytes)}
                            {m.chineseDescription ? ` · ${m.chineseDescription}` : ''}
                          </div>
                        </div>
                        <ToggleSwitch
                          label={`${m.enabled ? '停用' : '启用'} ${displayTitle}`}
                          checked={m.enabled}
                          disabled={togglingMod === m.fileName}
                          onChange={() => void toggleModInline(m)}
                        />
                      </div>
                    );
                  })}
                </div>
                {mods.length > 5 && (
                  <div style={{ paddingTop: 10, display: 'flex', justifyContent: 'space-between', fontSize: 12 }} className="muted">
                    <span>已启用 {enabledModCount} / 共 {mods.length} 个模组</span>
                    <button
                      type="button"
                      className="cd-text-action"
                      style={{ fontSize: 12 }}
                      onClick={() => onOpenInstanceDetail(selected.versionId, 'content')}
                    >
                      查看其余 {mods.length - 5} 个
                    </button>
                  </div>
                )}
              </>
            )
          ) : saves.length === 0 ? (
            <p className="cd-empty" style={{ margin: 0 }}>
              还没有本地世界存档。启动游戏并创建世界后会出现在这里。
            </p>
          ) : (
            <div className="cd-rows">
              {saves.slice(0, 5).map((s) => {
                const mode = formatGameMode(s.gameType, s.hardcore);
                const canQuickPlay = supportsQuickPlayWorld(selected.minecraftVersion);
                return (
                  <div key={s.saveName} className="cd-row">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                      {s.iconDataUrl && (
                        <img src={s.iconDataUrl} alt="" className="cd-cover-avatar cd-cover-avatar--sm" />
                      )}
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                          <span className="cd-cell-title truncate">{s.levelName || s.saveName}</span>
                          {mode && <Badge tone={s.hardcore ? 'negative' : 'neutral'}>{mode}</Badge>}
                        </div>
                        <div className="cd-cell-sub num">
                          上次游玩 {formatLastPlayed(s.lastModified || s.lastPlayed)} · {formatBytes(s.sizeBytes)}
                          {s.versionName ? ` · ${s.versionName}` : ''}
                        </div>
                      </div>
                    </div>
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 10, flex: 'none' }}>
                      {canQuickPlay && (
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={starting || isRunning || blocked}
                          onClick={() => void handleLaunch({ worldName: s.folderName || s.saveName, worldLabel: s.levelName || s.saveName })}
                        >
                          进世界
                        </Button>
                      )}
                      <button
                        type="button"
                        className="cd-text-action"
                        onClick={() => onOpenInstanceDetail(selected.versionId, 'saves')}
                      >
                        管理
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <section className="cd-panel" aria-labelledby="quick-tools-title">
            <div className="cd-panel-head">
              <h2 className="cd-section-title" id="quick-tools-title">快捷操作</h2>
            </div>
            <div className="cd-tools-grid">
              <button
                type="button"
                className="cd-tool-btn"
                onClick={() => void openDir(() => api.launcher.openInstanceGameDirectory(req), '无法打开游戏目录')}
              >
                <FolderOpen size={15} />
                <span className="truncate">游戏目录</span>
              </button>
              <button
                type="button"
                className="cd-tool-btn"
                onClick={() => void openDir(() => api.launcher.openInstanceContentDir({ ...req, kind: 'mods' }), '模组文件夹尚不存在')}
              >
                <Package size={15} />
                <span className="truncate">模组目录</span>
              </button>
              <button
                type="button"
                className="cd-tool-btn"
                onClick={() => (onOpenLiveLogs ? onOpenLiveLogs() : onOpenInstanceDetail(selected.versionId, 'diagnostics'))}
              >
                <TerminalWindow size={15} />
                <span className="truncate">实时日志</span>
              </button>
              <button
                type="button"
                className="cd-tool-btn"
                disabled={backingUp}
                onClick={() => void backupSelected()}
              >
                <Archive size={15} />
                <span className="truncate">{backingUp ? '备份中…' : '备份实例'}</span>
              </button>
            </div>
          </section>

          {api.servers && (
            <section className="cd-panel" aria-labelledby="quick-servers-title">
              <div className="cd-panel-head" style={{ flexWrap: 'wrap', gap: 6 }}>
                <h2 className="cd-section-title" id="quick-servers-title">服务器直连</h2>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  {api.servers.importFromInstance && (
                    <button
                      type="button"
                      className="cd-text-action"
                      style={{ color: 'var(--muted)', fontSize: 12 }}
                      title="从当前实例的 servers.dat 导入游戏内服务器列表"
                      onClick={() => void importServersFromCurrent()}
                    >
                      导入
                    </button>
                  )}
                  {api.servers.syncToInstance && servers.length > 0 && (
                    <button
                      type="button"
                      className="cd-text-action"
                      style={{ color: 'var(--muted)', fontSize: 12 }}
                      title="将收藏的服务器同步写入当前实例的 servers.dat"
                      onClick={() => void syncServersToCurrent()}
                    >
                      同步到实例
                    </button>
                  )}
                  {servers.length > 0 && (
                    <button
                      type="button"
                      className="cd-text-action"
                      style={{ color: 'var(--muted)', display: 'inline-flex', alignItems: 'center', gap: 4 }}
                      disabled={pinging}
                      onClick={() => void pingAllServers(servers)}
                    >
                      <ArrowsClockwise size={13} />
                      <span>{pinging ? '测速中…' : '刷新'}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="cd-text-action"
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}
                    onClick={() => setAddServerOpen((v) => !v)}
                  >
                    <Plus size={13} />
                    <span>{addServerOpen ? '收起' : '添加'}</span>
                  </button>
                </div>
              </div>

              {addServerOpen && (
                <form
                  onSubmit={(e) => void submitNewServer(e)}
                  style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 12 }}
                >
                  <input
                    className="cd-input"
                    style={{ height: 32 }}
                    placeholder="服务器名称（如：好友生存服）"
                    value={newServerName}
                    onChange={(e) => setNewServerName(e.target.value)}
                  />
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      className="cd-input code"
                      style={{ height: 32 }}
                      placeholder="地址，如 mc.hypixel.net 或 127.0.0.1:25565"
                      value={newServerAddr}
                      onChange={(e) => setNewServerAddr(e.target.value)}
                    />
                    <Button size="sm" type="submit" variant="primary" disabled={!newServerAddr.trim()}>保存</Button>
                  </div>
                </form>
              )}

              {servers.length === 0 ? (
                <p className="cd-empty" style={{ margin: 0 }}>收藏常用服务器后，点击即可启动当前实例并自动直连进服。</p>
              ) : (
                <div className="cd-rows">
                  {servers.slice(0, 4).map((srv) => {
                    const ping = pings[srv.id];
                    return (
                      <div className="cd-row" key={srv.id}>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                            <Dot tone={!ping ? 'neutral' : ping.online ? 'accent' : 'negative'} />
                            <span className="cd-cell-title truncate">{srv.name}</span>
                            {ping?.online && ping.latencyMs !== undefined && (
                              <span className="faint num" style={{ fontSize: 11 }}>{ping.latencyMs} ms</span>
                            )}
                          </div>
                          <div className="cd-cell-sub num truncate" title={`${srv.host}:${srv.port}`}>
                            {srv.host}{srv.port !== 25565 ? `:${srv.port}` : ''}
                            {ping?.online && ping.playersOnline !== undefined
                              ? ` · ${ping.playersOnline}/${ping.playersMax ?? '?'} 在线`
                              : ping && !ping.online
                                ? ' · 离线'
                                : ''}
                          </div>
                        </div>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flex: 'none' }}>
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={starting || isRunning || blocked}
                            onClick={() => void handleLaunch(srv)}
                          >
                            直连
                          </Button>
                          <button
                            type="button"
                            className="cd-text-action"
                            style={{ color: 'var(--faint)', fontSize: 12 }}
                            onClick={() => void deleteServer(srv.id)}
                          >
                            删
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          <section className="cd-panel" aria-labelledby="recent-saves-title">
            <div className="cd-panel-head">
              <h2 className="cd-section-title" id="recent-saves-title">最近存档</h2>
              <button
                type="button"
                className="cd-text-action"
                onClick={() => onOpenInstanceDetail(selected.versionId, 'saves')}
              >
                全部 {saves.length} 个
              </button>
            </div>
            {saves.length === 0 ? (
              <p className="cd-empty" style={{ margin: 0 }}>还没有本地存档，进入游戏创建世界后会显示在这里。</p>
            ) : (
              <div className="cd-rows">
                {saves.slice(0, 3).map((s) => {
                  const mode = formatGameMode(s.gameType, s.hardcore);
                  const canQuickPlay = supportsQuickPlayWorld(selected.minecraftVersion);
                  return (
                    <div className="cd-row" key={s.saveName}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                        {s.iconDataUrl && (
                          <img src={s.iconDataUrl} alt="" className="cd-cover-avatar cd-cover-avatar--sm" />
                        )}
                        <div style={{ minWidth: 0 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
                            <span className="cd-cell-title truncate">{s.levelName || s.saveName}</span>
                            {mode && <Badge tone={s.hardcore ? 'negative' : 'neutral'}>{mode}</Badge>}
                          </div>
                          <div className="cd-cell-sub num">
                            {formatLastPlayed(s.lastModified || s.lastPlayed)} · {formatBytes(s.sizeBytes)}
                          </div>
                        </div>
                      </div>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flex: 'none' }}>
                        {canQuickPlay && (
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={starting || isRunning || blocked}
                            onClick={() => void handleLaunch({ worldName: s.folderName || s.saveName, worldLabel: s.levelName || s.saveName })}
                          >
                            进世界
                          </Button>
                        )}
                        <button
                          type="button"
                          className="cd-text-action"
                          onClick={() => onOpenInstanceDetail(selected.versionId, 'saves')}
                        >
                          管理
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
