import { useCallback, useEffect, useRef, useState } from 'react';
import type { LauncherAccountCatalog } from '../../../../../src/desktop/launcherAccountSchemas.js';
import type { GameInstallationSnapshot } from '../../../../../src/desktop/gameInstallationSchemas.js';
import type { ContentTaskSnapshot } from '../../../../../src/desktop/launcherContentSchemas.js';
import type { DownloadQueueSnapshot } from '../../../../../src/launcher/downloadSchemas.js';
import type { InstanceMetadata } from '../../../../../src/launcher/instanceMetadata.js';
import type { JavaRuntimeInfo } from '../../../../../src/launcher/javaRuntimeManager.js';
import type {
  LauncherSettings,
  LauncherVersionInfo,
  MinecraftLauncherSnapshot
} from '../../../../../src/launcher/launcherSchemas.js';
import type { PreLaunchHealthCheckResult } from '../../../../../src/launcher/preLaunchHealthCheck.js';
import type { MultiplayerSnapshot } from '../../../../../src/multiplayer/stateMachine.js';
import { getCraftDeckApi, type NavTabId } from '../api/launcherApi.js';
import { formatErrorMessage } from '../errors.js';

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
  const [packInstall, setPackInstall] = useState<ContentTaskSnapshot | null>(null);
  const [repairInstall, setRepairInstall] = useState<DownloadQueueSnapshot | null>(null);
  const [multiplayer, setMultiplayer] = useState<MultiplayerSnapshot | null>(null);
  const [serverAddress, setServerAddress] = useState<{ host: string; port: number } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  const startupSelectionAppliedRef = useRef(false);
  const handledTerminalRunsRef = useRef(new Set<string>());

  const showToast = useCallback((message: string) => {
    setToast(message);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3600);
    return () => clearTimeout(timer);
  }, [toast]);

  const refresh = useCallback(async () => {
    const [nextSettings, nextAccounts, nextVersions, nextMeta, nextJava, nextStatus] = await Promise.all([
      api.settings.read(),
      api.accounts.catalog().catch(() => null),
      api.launcher.scanVersions().catch(() => [] as LauncherVersionInfo[]),
      api.instances.readMetadata().catch(() => ({ instances: {} })),
      api.launcher.scanJava().catch(() => [] as JavaRuntimeInfo[]),
      api.launcher.status().catch(() => ({ status: 'stopped' } as MinecraftLauncherSnapshot))
    ]);

    let resolvedSettings = nextSettings;
    if (!startupSelectionAppliedRef.current) {
      startupSelectionAppliedRef.current = true;
      const startup = await api.instances.startupSelection?.().catch(() => null);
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

    setSettings(resolvedSettings);
    setAccounts(nextAccounts);
    setInstances(nextVersions);
    setMetadata(nextMeta.instances);
    setJavaRuntimes(nextJava);
    setLaunchStatus(nextStatus);

    if (resolvedSettings.selectedVersionId && nextVersions.length > 0) {
      const check = await api.launcher
        .healthCheck({
          minecraftRoot: resolvedSettings.minecraftRoot,
          javaPath: resolvedSettings.javaPath,
          versionId: resolvedSettings.selectedVersionId
        })
        .catch(() => null);
      setHealthCheck(check);
    } else {
      setHealthCheck(null);
    }

    if (resolvedSettings.enableMultiplayer) {
      const mp = await api.multiplayer.getStatus().catch(() => null);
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

  // Poll active install / download snapshots while tasks are running, and react on completion/failure
  useEffect(() => {
    const activeGame = Boolean(gameInstall && ['queued', 'running', 'canceling'].includes(gameInstall.status));
    const activeContent = Boolean(contentInstall && ['running', 'canceling'].includes(contentInstall.status));
    const activePack = Boolean(packInstall && ['running', 'canceling'].includes(packInstall.status));
    if (!activeGame && !activeContent && !activePack) return;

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
            await api.games.adopt({ runId: g.runId }).catch(() => undefined);
            await refresh();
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
          if (c.status === 'ready') {
            handledTerminalRunsRef.current.add(key);
            await refresh();
            showToast(c.message || '资源安装完成');
          } else if (c.status === 'failed') {
            handledTerminalRunsRef.current.add(key);
            await refresh();
            showToast(c.manualDownloads?.length
              ? `有 ${c.manualDownloads.length} 个资源需前往原站手动下载，请点击顶部提示查看`
              : (c.message || '资源下载失败，可在顶部重试'));
          } else if (c.status === 'canceled') {
            handledTerminalRunsRef.current.add(key);
            await refresh();
          }
        }
      }
      if (p) {
        setPackInstall(p);
        const key = `pack:${p.runId ?? 'x'}:${p.status}`;
        if (!handledTerminalRunsRef.current.has(key)) {
          if (p.status === 'ready') {
            handledTerminalRunsRef.current.add(key);
            await refresh();
            showToast(p.message || '整合包导入完成');
          } else if (p.status === 'failed') {
            handledTerminalRunsRef.current.add(key);
            showToast(p.manualDownloads?.length
              ? `整合包中有 ${p.manualDownloads.length} 个文件需手动下载，请点击顶部提示查看`
              : (p.message || '整合包导入失败，可在顶部重试'));
          }
        }
      }
    }, 800);
    return () => clearInterval(timer);
  }, [api, gameInstall, contentInstall, packInstall, refresh, showToast]);

  const updateSettings = useCallback(
    async (patch: Partial<LauncherSettings>) => {
      if (!settings) return;
      const saved = await api.settings.save({ ...settings, ...patch });
      setSettings(saved);
      await refresh();
      return saved;
    },
    [api, settings, refresh]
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
    packInstall,
    setPackInstall,
    repairInstall,
    setRepairInstall,
    multiplayer,
    serverAddress,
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
