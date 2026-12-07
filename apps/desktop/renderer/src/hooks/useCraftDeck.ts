import { useCallback, useEffect, useRef, useState } from 'react';
import type { LauncherAccountCatalog } from '../../../../../src/desktop/launcherAccountSchemas.js';
import type { GameInstallationSnapshot } from '../../../../../src/desktop/gameInstallationSchemas.js';
import type { ContentInstallRequest, ContentTaskSnapshot } from '../../../../../src/desktop/launcherContentSchemas.js';
import type { DownloadQueueSnapshot } from '../../../../../src/launcher/downloadSchemas.js';
import type { InstanceMetadata } from '../../../../../src/launcher/instanceMetadata.js';
import type { JavaRuntimeInfo } from '../../../../../src/launcher/javaRuntimeManager.js';
import type {
  LauncherSettings,
  LauncherVersionInfo,
  MinecraftLauncherSnapshot
} from '../../../../../src/launcher/launcherSchemas.js';
import type { PreLaunchHealthCheckResult } from '../../../../../src/launcher/preLaunchHealthCheck.js';
import type { LauncherUpdateCheckResult, LauncherUpdateDownloadState } from '../../../../../src/launcher/appUpdater.js';
import type { MultiplayerSnapshot } from '../../../../../src/multiplayer/stateMachine.js';
import { getCraftDeckApi, type NavTabId } from '../api/launcherApi.js';
import { formatErrorMessage } from '../errors.js';

export type QueuedContentInstall = {
  key: string;
  projectKey: string;
  title: string;
  targetLabel: string;
  request: ContentInstallRequest;
};

export type CraftDeckState = {
  ready: boolean;
  tab: NavTabId;
  selectedDetailId: string | null;
  settings: LauncherSettings | null;
  accounts: LauncherAccountCatalog | null;
  instances: LauncherVersionInfo[];
  metadata: Record<string, InstanceMetadata>;
  javaRuntimes: JavaRuntimeInfo[];
  launchStatus: MinecraftLauncherSnapshot;
  healthCheck: PreLaunchHealthCheckResult | null;
  gameInstall: GameInstallationSnapshot | null;
  contentInstall: ContentTaskSnapshot | null;
  packInstall: ContentTaskSnapshot | null;
  repairInstall: DownloadQueueSnapshot | null;
  multiplayer: MultiplayerSnapshot | null;
  serverAddress: { host: string; port: number } | null;
  toast: string | null;
};

function previewParam(name: string): string | null {
  if (typeof window === 'undefined') return null;
  return new URLSearchParams(window.location.search).get(name);
}

const NAV_TABS: NavTabId[] = ['home', 'instances', 'download', 'multiplayer', 'settings'];

export function useCraftDeck() {
  const api = getCraftDeckApi();
  // Browser preview only: ?tab=settings opens a screen directly. Ignored in the real desktop app.
  const initialTab = api.isMock ? (previewParam('tab') as NavTabId | null) : null;
  const [tab, setTab] = useState<NavTabId>(initialTab && NAV_TABS.includes(initialTab) ? initialTab : 'home');
  const [selectedDetailId, setSelectedDetailId] = useState<string | null>(api.isMock ? previewParam('detail') : null);
  const [settings, setSettings] = useState<LauncherSettings | null>(null);
  const [accounts, setAccounts] = useState<LauncherAccountCatalog | null>(null);
  const [instances, setInstances] = useState<LauncherVersionInfo[]>([]);
  const [metadata, setMetadata] = useState<Record<string, InstanceMetadata>>({});
  const [javaRuntimes, setJavaRuntimes] = useState<JavaRuntimeInfo[]>([]);
  const [launchStatus, setLaunchStatus] = useState<MinecraftLauncherSnapshot>({ status: 'stopped' });
  const [healthCheck, setHealthCheck] = useState<PreLaunchHealthCheckResult | null>(null);
  const [gameInstall, setGameInstall] = useState<GameInstallationSnapshot | null>(null);
  const [contentInstall, setContentInstall] = useState<ContentTaskSnapshot | null>(null);
  const [queuedContentInstalls, setQueuedContentInstalls] = useState<QueuedContentInstall[]>([]);
  const [activeContentQueueItem, setActiveContentQueueItem] = useState<QueuedContentInstall | null>(null);
  const [contentCompletedSeq, setContentCompletedSeq] = useState(0);
  const [packInstall, setPackInstall] = useState<ContentTaskSnapshot | null>(null);
  const [repairInstall, setRepairInstall] = useState<DownloadQueueSnapshot | null>(null);
  const [multiplayer, setMultiplayer] = useState<MultiplayerSnapshot | null>(null);
  const [serverAddress, setServerAddress] = useState<{ host: string; port: number } | null>(null);
  const [activeSkinDataUrl, setActiveSkinDataUrl] = useState<string | undefined>(undefined);
  const [instanceCovers, setInstanceCovers] = useState<Record<string, string>>({});
  const [updateInfo, setUpdateInfo] = useState<LauncherUpdateCheckResult | null>(null);
  const [updateDownload, setUpdateDownload] = useState<LauncherUpdateDownloadState>({
    status: 'idle',
    downloadedBytes: 0,
    totalBytes: 0,
    percent: 0
  });
  const [toast, setToast] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  const startupSelectionAppliedRef = useRef(false);
  const updateCheckedRef = useRef(false);
  const handledTerminalRunsRef = useRef(new Set<string>());
  const contentQueueRef = useRef<QueuedContentInstall[]>([]);
  const activeContentQueueItemRef = useRef<QueuedContentInstall | null>(null);
  const drainingQueueRef = useRef(false);
  const refreshSeqRef = useRef(0);
  const settingsRef = useRef<LauncherSettings | null>(null);

  const showToast = useCallback((message: string) => {
    setToast(message);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3600);
    return () => clearTimeout(timer);
  }, [toast]);

  const refresh = useCallback(async (opts?: { forceJavaRefresh?: boolean }) => {
    const seq = (refreshSeqRef.current += 1);
    const [nextSettings, nextAccounts, nextVersions, nextMeta, nextJava, nextStatus] = await Promise.all([
      api.settings.read(),
      api.accounts.catalog().catch(() => null),
      api.launcher.scanVersions().catch(() => [] as LauncherVersionInfo[]),
      api.instances.readMetadata().catch(() => ({ instances: {} })),
      api.launcher.scanJava(opts?.forceJavaRefresh ? { forceRefresh: true } : undefined).catch(() => [] as JavaRuntimeInfo[]),
      api.launcher.status().catch(() => ({ status: 'stopped' } as MinecraftLauncherSnapshot))
    ]);
    if (seq !== refreshSeqRef.current) return;

    let resolvedSettings = nextSettings;
    if (!startupSelectionAppliedRef.current) {
      startupSelectionAppliedRef.current = true;
      const startup = await api.instances.startupSelection?.().catch(() => null);
      if (seq !== refreshSeqRef.current) return;
      if (startup?.instanceId && nextVersions.some((v) => v.versionId === startup.instanceId)) {
        resolvedSettings = { ...resolvedSettings, selectedVersionId: startup.instanceId };
      }
    }
    if (!resolvedSettings.selectedVersionId && nextVersions[0]) {
      resolvedSettings = { ...resolvedSettings, selectedVersionId: nextVersions[0].versionId };
    } else if (
      resolvedSettings.selectedVersionId
      && nextVersions.length > 0
      && !nextVersions.some((v) => v.versionId === resolvedSettings.selectedVersionId)
    ) {
      resolvedSettings = { ...resolvedSettings, selectedVersionId: nextVersions[0]!.versionId };
    }

    settingsRef.current = resolvedSettings;
    setSettings(resolvedSettings);
    setAccounts(nextAccounts);
    setInstances(nextVersions);
    setMetadata(nextMeta.instances);
    setJavaRuntimes(nextJava);
    setLaunchStatus(nextStatus);

    if (nextVersions.length > 0 && api.instances.readAllCovers) {
      const covers = await api.instances
        .readAllCovers({ versionIds: nextVersions.map((v) => v.versionId) })
        .catch(() => ({} as Record<string, string>));
      if (seq !== refreshSeqRef.current) return;
      setInstanceCovers(covers);
    } else {
      setInstanceCovers({});
    }

    if (resolvedSettings.selectedVersionId && nextVersions.length > 0) {
      const check = await api.launcher
        .healthCheck({
          minecraftRoot: resolvedSettings.minecraftRoot,
          javaPath: resolvedSettings.javaPath,
          versionId: resolvedSettings.selectedVersionId
        })
        .catch(() => null);
      if (seq !== refreshSeqRef.current) return;
      setHealthCheck(check);
    } else {
      setHealthCheck(null);
    }

    if (resolvedSettings.enableMultiplayer) {
      const mp = await api.multiplayer.getStatus().catch(() => null);
      if (seq !== refreshSeqRef.current) return;
      if (mp) {
        setMultiplayer(mp.snapshot);
        setServerAddress(mp.serverAddress);
      }
    } else {
      setMultiplayer(null);
      setServerAddress(null);
    }
    setReady(true);
  }, [api]);

  const refreshCovers = useCallback(async () => {
    if (!api.instances.readAllCovers) return;
    const versionIds = instances.map((v) => v.versionId);
    if (!versionIds.length) {
      setInstanceCovers({});
      return;
    }
    const covers = await api.instances.readAllCovers({ versionIds }).catch(() => ({} as Record<string, string>));
    setInstanceCovers(covers);
  }, [api, instances]);

  const refreshSkin = useCallback(async (accountId?: string) => {
    const id = accountId ?? accounts?.activeAccountId;
    if (!id || !api.skins) {
      setActiveSkinDataUrl(undefined);
      return;
    }
    try {
      const res = await api.skins.get({ accountId: id });
      setActiveSkinDataUrl(res.skinDataUrl);
    } catch {
      setActiveSkinDataUrl(undefined);
    }
  }, [api, accounts?.activeAccountId]);

  useEffect(() => {
    void refreshSkin(accounts?.activeAccountId);
  }, [accounts?.activeAccountId, refreshSkin]);

  const checkForUpdates = useCallback(async (silent = false) => {
    if (!api.updater) return null;
    try {
      const res = await api.updater.check();
      setUpdateInfo(res);
      if (!silent) {
        if (res.error) showToast(res.error);
        else if (res.hasUpdate) showToast(`发现新版本 CraftDeck v${res.latestVersion}`);
        else showToast(`当前已是最新版本（v${res.currentVersion}）`);
      }
      return res;
    } catch {
      if (!silent) showToast('检查更新失败，请稍后重试');
      return null;
    }
  }, [api, showToast]);

  useEffect(() => {
    if (!ready || !settings || updateCheckedRef.current) return;
    updateCheckedRef.current = true;
    if (settings.autoCheckUpdates !== false) {
      void checkForUpdates(true);
    }
  }, [ready, settings, checkForUpdates]);

  useEffect(() => {
    void refresh();
    let prevLaunchStatus: MinecraftLauncherSnapshot['status'] = 'stopped';
    const offLaunch = api.launcher.onState((snap) => {
      setLaunchStatus(snap);
      if (prevLaunchStatus === 'running' && snap.status !== 'running') {
        void refresh();
        if (snap.status === 'error') {
          showToast('游戏异常退出，可在「日志与诊断」查看崩溃原因');
        }
      }
      prevLaunchStatus = snap.status;
    });
    const offRepair = api.repair.onProgress((snap) => {
      setRepairInstall(snap);
      const runKey = snap.run?.runId ? `repair:${snap.run.runId}:${snap.status}` : '';
      if (runKey && !handledTerminalRunsRef.current.has(runKey)) {
        if (snap.status === 'completed') {
          handledTerminalRunsRef.current.add(runKey);
          showToast('游戏文件补全完成');
          void refresh();
        } else if (snap.status === 'failed') {
          handledTerminalRunsRef.current.add(runKey);
          showToast('文件补全失败，可在顶部重试');
        }
      }
    });
    const offMp = api.multiplayer.onEvent?.((snap) => {
      setMultiplayer(snap);
      setServerAddress(snap.phase === 'joined' && snap.remoteAddress ? snap.remoteAddress : null);
    });
    const offShortcut = api.instances.onShortcutSelection?.(({ instanceId }) => {
      setSettings((prev) => (prev ? { ...prev, selectedVersionId: instanceId } : prev));
      setSelectedDetailId(null);
      setTab('home');
      void api.settings.read().then(async (cur) => {
        if (cur.selectedVersionId !== instanceId) {
          await api.settings.save({ ...cur, selectedVersionId: instanceId });
        }
        await refresh();
      }).catch(() => undefined);
    });
    return () => {
      offLaunch();
      offRepair();
      offMp?.();
      offShortcut?.();
    };
  }, [api, refresh, showToast]);

  // Apply light/dark/system theme dynamically to document root
  useEffect(() => {
    if (typeof document === 'undefined' || !settings) return;
    const pref = settings.theme ?? 'light';
    const media = pref === 'system' ? window.matchMedia?.('(prefers-color-scheme: dark)') : undefined;
    const apply = () => {
      const resolved = pref === 'system' ? (media?.matches ? 'dark' : 'light') : pref;
      document.documentElement.setAttribute('data-theme', resolved);
    };
    apply();
    media?.addEventListener?.('change', apply);
    return () => media?.removeEventListener?.('change', apply);
  }, [settings?.theme]);

  // Keep user off multiplayer tab if toggle turns off
  useEffect(() => {
    if (settings && !settings.enableMultiplayer && tab === 'multiplayer') {
      setTab('home');
    }
  }, [settings, tab]);

  const drainContentQueue = useCallback(async () => {
    if (drainingQueueRef.current || activeContentQueueItemRef.current) return;
    const next = contentQueueRef.current[0];
    if (!next) return;
    drainingQueueRef.current = true;
    try {
      // Check if an external content task (e.g. from InstanceDetailView updater) is still running
      const currentSnap = await api.content.snapshot().catch(() => undefined);
      if (currentSnap && ['running', 'canceling'].includes(currentSnap.status)) {
        setContentInstall(currentSnap);
        return;
      }
      const item = contentQueueRef.current.shift();
      if (!item) return;
      setQueuedContentInstalls([...contentQueueRef.current]);
      activeContentQueueItemRef.current = item;
      setActiveContentQueueItem(item);
      try {
        const snap = await api.content.install(item.request);
        setContentInstall(snap);
        if (snap.status !== 'running' && snap.status !== 'canceling') {
          activeContentQueueItemRef.current = null;
          setActiveContentQueueItem(null);
          setContentCompletedSeq((n) => n + 1);
          if (snap.status === 'ready') {
            showToast(
              contentQueueRef.current.length > 0
                ? `已安装 ${item.title}，继续安装队列中剩余 ${contentQueueRef.current.length} 项`
                : `已将 ${item.title} 安装到 ${item.targetLabel}`
            );
          } else if (snap.status === 'failed') {
            showToast(snap.message || `安装 ${item.title} 失败`);
          }
          await refresh();
          drainingQueueRef.current = false;
          if (contentQueueRef.current.length > 0) void drainContentQueue();
          return;
        }
      } catch (error) {
        activeContentQueueItemRef.current = null;
        setActiveContentQueueItem(null);
        showToast(formatErrorMessage(error, `安装 ${item.title} 失败`));
        drainingQueueRef.current = false;
        if (contentQueueRef.current.length > 0) void drainContentQueue();
        return;
      }
    } finally {
      drainingQueueRef.current = false;
    }
  }, [api, refresh, showToast]);

  const enqueueContentInstall = useCallback((item: QueuedContentInstall): 'started' | 'queued' | 'duplicate' => {
    if (
      activeContentQueueItemRef.current?.key === item.key
      || contentQueueRef.current.some((q) => q.key === item.key)
    ) {
      return 'duplicate';
    }
    const alreadyBusy = Boolean(
      activeContentQueueItemRef.current
      || drainingQueueRef.current
      || (contentInstall && ['running', 'canceling'].includes(contentInstall.status))
    );
    contentQueueRef.current.push(item);
    setQueuedContentInstalls([...contentQueueRef.current]);
    if (!alreadyBusy) {
      void drainContentQueue();
      return 'started';
    }
    return 'queued';
  }, [contentInstall, drainContentQueue]);

  const clearContentQueue = useCallback(() => {
    contentQueueRef.current = [];
    setQueuedContentInstalls([]);
  }, []);

  // Poll active install / download snapshots while tasks are running, and react on completion/failure
  useEffect(() => {
    const activeGame = Boolean(gameInstall && ['queued', 'running', 'canceling'].includes(gameInstall.status));
    const activeContent = Boolean(contentInstall && ['running', 'canceling'].includes(contentInstall.status));
    const activePack = Boolean(packInstall && ['running', 'canceling'].includes(packInstall.status));
    if (!activeGame && !activeContent && !activePack) {
      if (contentQueueRef.current.length > 0 && !activeContentQueueItemRef.current) {
        void drainContentQueue();
      }
      return;
    }

    const timer = setInterval(async () => {
      const [g, c, p] = await Promise.all([
        activeGame ? api.games.snapshot().catch(() => undefined) : Promise.resolve(undefined),
        activeContent ? api.content.snapshot().catch(() => undefined) : Promise.resolve(undefined),
        activePack ? api.content.packSnapshot().catch(() => undefined) : Promise.resolve(undefined)
      ]);
      if (g) {
        setGameInstall(g);
        const key = `game:${g.runId}:${g.status}`;
        if (!handledTerminalRunsRef.current.has(key)) {
          if (g.status === 'ready') {
            handledTerminalRunsRef.current.add(key);
            const adopted = await api.games.adopt({ runId: g.runId }).catch(() => undefined);
            if (adopted && settings?.autoApplyOptionsTemplate) {
              await api.instances.applyOptionsTemplate?.({
                minecraftRoot: adopted.minecraftRoot,
                versionId: adopted.versionId,
                overwrite: false
              }).catch(() => undefined);
            }
            if (adopted && settings?.defaultChineseForNewInstances !== false) {
              await api.instances.ensureChineseLanguage?.({
                minecraftRoot: adopted.minecraftRoot,
                versionId: adopted.versionId
              }).catch(() => undefined);
            }
            await refresh({ forceJavaRefresh: true });
            showToast(`已安装并切换到 ${g.request.instanceId}`);
          } else if (g.status === 'failed') {
            handledTerminalRunsRef.current.add(key);
            showToast(g.message || formatErrorMessage(g.errorCode, `安装 ${g.request.instanceId} 失败，可在顶部重试`));
          } else if (g.status === 'canceled') {
            handledTerminalRunsRef.current.add(key);
            showToast(`已取消安装 ${g.request.instanceId}`);
          }
        }
      }
      if (c) {
        setContentInstall(c);
        const key = `content:${c.runId ?? 'x'}:${c.status}`;
        if (!handledTerminalRunsRef.current.has(key)) {
          if (c.status === 'ready' || c.status === 'failed' || c.status === 'canceled') {
            handledTerminalRunsRef.current.add(key);
            const finishedItem = activeContentQueueItemRef.current;
            activeContentQueueItemRef.current = null;
            setActiveContentQueueItem(null);
            setContentCompletedSeq((n) => n + 1);
            await refresh();
            const remaining = contentQueueRef.current.length;
            if (c.status === 'ready') {
              showToast(
                finishedItem
                  ? remaining > 0
                    ? `已安装 ${finishedItem.title}，继续安装队列中剩余 ${remaining} 项`
                    : `已将 ${finishedItem.title} 安装到 ${finishedItem.targetLabel}`
                  : (c.message || '资源安装完成')
              );
            } else if (c.status === 'failed') {
              showToast(c.manualDownloads?.length
                ? `有 ${c.manualDownloads.length} 个资源需前往原站手动下载，请点击顶部提示查看`
                : (c.message || `${finishedItem?.title ?? '资源'} 下载失败，可在顶部重试`));
            }
            if (remaining > 0 && c.status !== 'canceled') {
              void drainContentQueue();
            }
          }
        }
      }
      if (p) {
        setPackInstall(p);
        const key = `pack:${p.runId ?? 'x'}:${p.status}`;
        if (!handledTerminalRunsRef.current.has(key)) {
          if (p.status === 'ready') {
            handledTerminalRunsRef.current.add(key);
            await refresh({ forceJavaRefresh: true });
            showToast(p.message || '整合包导入完成');
          } else if (p.status === 'failed') {
            handledTerminalRunsRef.current.add(key);
            showToast(p.manualDownloads?.length
              ? `整合包中有 ${p.manualDownloads.length} 个文件需手动下载，请点击顶部提示查看`
              : (p.message || '整合包导入失败，可在顶部重试'));
          }
        }
      }
    }, 650);
    return () => clearInterval(timer);
  }, [api, gameInstall, contentInstall, packInstall, refresh, showToast, drainContentQueue]);

  const updateSettings = useCallback(
    async (patch: Partial<LauncherSettings>) => {
      const current = settingsRef.current;
      if (!current) return;
      const merged = { ...current, ...patch };
      settingsRef.current = merged;
      setSettings(merged);
      const saved = await api.settings.save(merged);
      settingsRef.current = saved;
      setSettings(saved);
      await refresh();
      return saved;
    },
    [api, refresh]
  );

  const retryGameInstall = useCallback(async (runId: string) => {
    try {
      handledTerminalRunsRef.current.delete(`game:${runId}:failed`);
      handledTerminalRunsRef.current.delete(`game:${runId}:canceled`);
      const snap = await api.games.resume({ runId });
      setGameInstall(snap);
      showToast(`正在重试安装 ${snap.request.instanceId}`);
    } catch (error) {
      showToast(formatErrorMessage(error, '重试安装失败'));
    }
  }, [api, showToast]);

  const retryContentInstall = useCallback(async (runId: string) => {
    try {
      const snap = await api.content.retry({ runId });
      setContentInstall(snap);
      showToast('正在重试下载资源');
    } catch (error) {
      showToast(formatErrorMessage(error, '重试下载失败'));
    }
  }, [api, showToast]);

  const retryPackInstall = useCallback(async (runId: string) => {
    try {
      const snap = await api.content.retryPack({ runId });
      setPackInstall(snap);
      showToast('正在重试导入整合包');
    } catch (error) {
      showToast(formatErrorMessage(error, '重试导入失败'));
    }
  }, [api, showToast]);

  const retryRepairInstall = useCallback(async (runId: string) => {
    try {
      const res = await api.repair.retry?.({ runId });
      if (res?.snapshot) setRepairInstall(res.snapshot);
      if (res && !res.ok) showToast(res.error?.message || '重试补全失败');
    } catch (error) {
      showToast(formatErrorMessage(error, '重试补全失败'));
    }
  }, [api, showToast]);

  useEffect(() => {
    const off = api.updater?.onProgress?.((next) => setUpdateDownload(next));
    void api.updater?.status?.().then((cur) => { if (cur) setUpdateDownload(cur); }).catch(() => undefined);
    return () => { off?.(); };
  }, [api]);

  const downloadUpdate = useCallback(async () => {
    if (!api.updater?.download) return;
    try {
      const res = await api.updater.download();
      setUpdateDownload(res);
      if (res.status === 'ready') {
        showToast(`新版 v${res.version ?? ''} 已下载并校验完成，点击「立即安装并重启更新」即可升级`);
      }
    } catch (error) {
      showToast(formatErrorMessage(error, '下载更新安装包失败'));
    }
  }, [api, showToast]);

  const cancelUpdateDownload = useCallback(async () => {
    if (!api.updater?.cancel) return;
    const res = await api.updater.cancel().catch(() => null);
    if (res) setUpdateDownload(res);
    showToast('已取消更新下载');
  }, [api, showToast]);

  const installDownloadedUpdate = useCallback(async () => {
    if (!api.updater?.install) return;
    try {
      await api.updater.install();
      showToast('正在启动安装程序并退出当前版本…');
    } catch (error) {
      showToast(formatErrorMessage(error, '启动更新安装程序失败'));
    }
  }, [api, showToast]);

  const dismissFailedTasks = useCallback(() => {
    setGameInstall((prev) => (prev?.status === 'failed' ? null : prev));
    setContentInstall((prev) => (prev?.status === 'failed' ? null : prev));
    setPackInstall((prev) => (prev?.status === 'failed' ? null : prev));
    setRepairInstall((prev) => (prev?.status === 'failed' ? null : prev));
  }, []);

  return {
    api,
    ready,
    tab,
    setTab,
    selectedDetailId,
    setSelectedDetailId,
    settings,
    accounts,
    instances,
    metadata,
    javaRuntimes,
    launchStatus,
    healthCheck,
    gameInstall,
    setGameInstall,
    contentInstall,
    setContentInstall,
    queuedContentInstalls,
    activeContentQueueItem,
    contentCompletedSeq,
    enqueueContentInstall,
    clearContentQueue,
    packInstall,
    setPackInstall,
    repairInstall,
    setRepairInstall,
    multiplayer,
    serverAddress,
    activeSkinDataUrl,
    refreshSkin,
    instanceCovers,
    refreshCovers,
    updateInfo,
    checkForUpdates,
    updateDownload,
    downloadUpdate,
    cancelUpdateDownload,
    installDownloadedUpdate,
    toast,
    showToast,
    refresh,
    updateSettings,
    retryGameInstall,
    retryContentInstall,
    retryPackInstall,
    retryRepairInstall,
    dismissFailedTasks
  };
}
