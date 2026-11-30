import { useCallback, useEffect, useState } from 'react';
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
  const [repairInstall, setRepairInstall] = useState<DownloadQueueSnapshot | null>(null);
  const [multiplayer, setMultiplayer] = useState<MultiplayerSnapshot | null>(null);
  const [serverAddress, setServerAddress] = useState<{ host: string; port: number } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  const showToast = useCallback((message: string) => {
    setToast(message);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3200);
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
    if (!resolvedSettings.selectedVersionId && nextVersions[0]) {
      resolvedSettings = { ...resolvedSettings, selectedVersionId: nextVersions[0].versionId };
    }
    setSettings(resolvedSettings);
    setAccounts(nextAccounts);
    setInstances(nextVersions);
    setMetadata(nextMeta.instances);
    setJavaRuntimes(nextJava);
    setLaunchStatus(nextStatus);

    if (resolvedSettings.selectedVersionId) {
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
    const offLaunch = api.launcher.onState((snap) => setLaunchStatus(snap));
    const offRepair = api.repair.onProgress((snap) => setRepairInstall(snap));
    const offMp = api.multiplayer.onEvent?.((snap) => {
      setMultiplayer(snap);
      setServerAddress(snap.phase === 'joined' && snap.remoteAddress ? snap.remoteAddress : null);
    });
    return () => {
      offLaunch();
      offRepair();
      offMp?.();
    };
  }, [api, refresh]);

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

  // Poll active install / download snapshots while tasks are running
  useEffect(() => {
    const active =
      (gameInstall && ['queued', 'running', 'canceling'].includes(gameInstall.status)) ||
      (contentInstall && ['running', 'canceling'].includes(contentInstall.status));
    if (!active) return;
    const timer = setInterval(async () => {
      const [g, c] = await Promise.all([
        api.games.snapshot().catch(() => undefined),
        api.content.snapshot().catch(() => undefined)
      ]);
      if (g) setGameInstall(g);
      if (c) setContentInstall(c);
    }, 800);
    return () => clearInterval(timer);
  }, [api, gameInstall, contentInstall]);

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
    repairInstall,
    setRepairInstall,
    multiplayer,
    serverAddress,
    toast,
    showToast,
    refresh,
    updateSettings
  };
}
