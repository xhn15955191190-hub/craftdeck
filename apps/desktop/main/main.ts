import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, Menu, nativeImage, nativeTheme, safeStorage, session, Tray } from 'electron';
import {
  INSTANCE_SHORTCUT_SELECTION_CHANNEL,
  secondInstanceShortcutPayload
} from '../../../src/desktop/instanceShortcut.js';
import {
  createDesktopWebPreferences,
  isDesktopNavigationAllowed,
  resolveDesktopRendererLoadTarget,
  resolveTrustedRuntimeFile,
  selectDesktopDevServerUrl,
  type DesktopRendererLoadTarget
} from '../../../src/desktop/desktopRuntimeSecurity.js';
import type { AsyncSafeStorageAdapter } from '../../../src/desktop/openAiSecureCredentialStore.js';
import { toLauncherIpcError } from '../../../src/desktop/ipcValidation.js';
import { DownloadManager, getRepairRunControlError } from '../../../src/launcher/downloadManager.js';
import {
  repairRunFailure,
  repairRunIdentitySchema,
  repairRunSuccess,
  type DownloadQueueSnapshot,
  type DownloadQueueStatus,
  type RepairPlan,
  type RepairRunOperationResult
} from '../../../src/launcher/downloadSchemas.js';
import { FullLauncherService } from '../../../src/launcher/fullLauncherService.js';
import { mergeInstanceLaunchSettings } from '../../../src/launcher/instanceManager.js';
import { readInstanceMetadataStore, updateInstanceMetadata } from '../../../src/launcher/instanceMetadata.js';
import { discoverJavaRuntimes, readJavaVersion } from '../../../src/launcher/javaRuntimeManager.js';
import type { LauncherSettings } from '../../../src/launcher/launcherSchemas.js';
import { readLauncherSettings } from '../../../src/launcher/launcherSettings.js';
import { listCrashReports, readCrashReport } from '../../../src/launcher/logManager.js';
import { MinecraftLauncher } from '../../../src/launcher/minecraftLauncher.js';
import { inspectVersionDirectory } from '../../../src/launcher/minecraftScanner.js';
import { runPreLaunchHealthCheck } from '../../../src/launcher/preLaunchHealthCheck.js';
import { applyDesktopContentSecurityPolicyHeader } from './ipc/cspPolicy.js';
import { applyElectronProxyConfig, createElectronNetFetch } from './electronNetFetch.js';
import { registerFullLauncherIpc } from './ipc/fullLauncherIpc.js';
import { registerLauncherExtrasIpc } from './ipc/launcherExtrasIpc.js';
import { registerLauncherInstancesIpc } from './ipc/launcherInstancesIpc.js';
import { registerLauncherIpc } from './ipc/launcherIpc.js';
import { registerLauncherProfilesIpc } from './ipc/launcherProfilesIpc.js';
import { registerLauncherRepairIpc } from './ipc/launcherRepairIpc.js';
import {
  disposeMultiplayerSession,
  feedMultiplayerLogLineIfActive,
  registerMultiplayerIpc
} from './ipc/multiplayerIpc.js';
import { createTrustedSenderHelpers } from './ipc/trustedSender.js';
import { disposeVoiceIpc, registerVoiceIpc } from './ipc/voiceIpc.js';
import { registerWindowIpc } from './ipc/windowIpc.js';

let mainWindow: BrowserWindow | undefined;
let tray: Tray | undefined;
let forceQuitRequested = false;
let quitCleanupPromise: Promise<void> | undefined;
let quitCleanupComplete = false;
let activeRepairPlan: RepairPlan | undefined;
let downloadManager: DownloadManager | undefined;
let downloadManagerSnapshotListener: ((snapshot: DownloadQueueSnapshot) => void) | undefined;

const mainDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDistRoot = path.resolve(mainDir, '..');
const appRoot = path.resolve(desktopDistRoot, '..', '..', '..');

function resolveAppIconPath(): string | undefined {
  const unpackedRoot = appRoot.replace(/app\.asar([\\/]?)$/i, 'app.asar.unpacked$1');
  const roots = unpackedRoot !== appRoot ? [unpackedRoot, appRoot] : [appRoot];
  const candidates: string[] = [];
  for (const root of roots) {
    if (process.platform === 'win32') {
      candidates.push(path.join(root, 'assets', 'icon.ico'));
    }
    candidates.push(path.join(root, 'assets', 'icon.png'));
  }
  return candidates.find((candidate) => fsSync.existsSync(candidate));
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function ensureTray(): Tray | undefined {
  if (tray && !tray.isDestroyed()) return tray;
  const iconPath = resolveAppIconPath();
  if (!iconPath) return undefined;
  const img = nativeImage.createFromPath(iconPath);
  if (img.isEmpty()) return undefined;
  tray = new Tray(img);
  tray.setToolTip('CraftDeck');
  tray.on('click', () => showMainWindow());
  tray.on('double-click', () => showMainWindow());
  const menu = Menu.buildFromTemplate([
    { label: '显示 CraftDeck', click: () => showMainWindow() },
    { type: 'separator' },
    {
      label: '退出 CraftDeck',
      click: () => {
        void requestQuitWithGameCheck();
      }
    }
  ]);
  tray.setContextMenu(menu);
  return tray;
}

function hideToTray(): boolean {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const t = ensureTray();
  if (!t) {
    mainWindow.minimize();
    return false;
  }
  mainWindow.hide();
  return true;
}

async function requestQuitWithGameCheck(): Promise<void> {
  if (minecraftLauncher.getSnapshot().status === 'running') {
    const res = await dialog.showMessageBox({
      type: 'warning',
      title: 'CraftDeck',
      message: 'Minecraft 正在运行中',
      detail: '直接退出 CraftDeck 会关闭当前正在运行的 Minecraft 游戏进程，未保存的进度可能丢失。',
      buttons: ['保持在后台运行', '仍要退出并结束游戏'],
      defaultId: 0,
      cancelId: 0
    });
    if (res.response !== 1) return;
  }
  forceQuitRequested = true;
  app.quit();
}

function applyAfterLaunchAction(action: 'keep' | 'minimize' | 'tray'): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (action === 'minimize') {
    mainWindow.minimize();
  } else if (action === 'tray') {
    hideToTray();
  }
}

const managedRendererTargets = new Map<number, DesktopRendererLoadTarget>();

const userDataPath = app.getPath('userData');
const desktopPaths = {
  dataDir: path.join(userDataPath, 'data'),
  logsDir: path.join(userDataPath, 'logs'),
  diagnosticsDir: path.join(userDataPath, 'diagnostics'),
  launcherSettingsPath: path.join(userDataPath, 'data', 'launcher-settings.json'),
  launcherInstancesPath: path.join(userDataPath, 'data', 'launcher-instances.json'),
  launchProfilesPath: path.join(userDataPath, 'data', 'launch-profiles.json'),
  downloadSourcesPath: path.join(userDataPath, 'data', 'download-sources.json'),
  instanceBackupsDir: path.join(userDataPath, 'backups', 'instances'),
  saveBackupsDir: path.join(userDataPath, 'backups', 'saves'),
  resourcePackBackupsDir: path.join(userDataPath, 'backups', 'resourcepacks'),
  shaderPackBackupsDir: path.join(userDataPath, 'backups', 'shaderpacks'),
  configBackupsDir: path.join(userDataPath, 'backups', 'configs')
};

const safeStorageAdapter: AsyncSafeStorageAdapter = {
  isAsyncEncryptionAvailable: async () => safeStorage.isEncryptionAvailable(),
  encryptStringAsync: async (plainText) => safeStorage.encryptString(plainText),
  decryptStringAsync: async (encrypted) => ({
    result: safeStorage.decryptString(encrypted),
    shouldReEncrypt: false
  }),
  getSelectedStorageBackend: () =>
    typeof safeStorage.getSelectedStorageBackend === 'function'
      ? safeStorage.getSelectedStorageBackend()
      : 'os'
};

const minecraftLauncher = new MinecraftLauncher();
let activePlaySession: { versionId: string; startedAtMs: number } | null = null;
const MAX_LIVE_LOG_LINES = 1_500;
const liveLogLines: string[] = [];
minecraftLauncher.on('output', (line: unknown) => {
  if (typeof line === 'string' && line) {
    liveLogLines.push(line);
    if (liveLogLines.length > MAX_LIVE_LOG_LINES) {
      liveLogLines.splice(0, liveLogLines.length - MAX_LIVE_LOG_LINES);
    }
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('launcher:log:line', line);
    }
    void feedMultiplayerLogLineIfActive(line);
  }
});
minecraftLauncher.on('status', (snapshot) => {
  if (snapshot.status === 'running' && snapshot.versionId) {
    liveLogLines.length = 0;
    const startedAtMs = snapshot.startedAt ? Date.parse(snapshot.startedAt) : Date.now();
    activePlaySession = {
      versionId: snapshot.versionId,
      startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : Date.now()
    };
  } else if (activePlaySession && snapshot.status !== 'running') {
    const finished = activePlaySession;
    activePlaySession = null;
    const elapsedSec = Math.max(0, Math.round((Date.now() - finished.startedAtMs) / 1000));
    if (elapsedSec > 0 && elapsedSec < 86_400 * 7) {
      void readInstanceMetadataStore(desktopPaths.launcherInstancesPath)
        .then((store) => {
          const prev = store.instances[finished.versionId]?.totalPlaytimeSeconds ?? 0;
          return updateInstanceMetadata({
            metadataPath: desktopPaths.launcherInstancesPath,
            versionId: finished.versionId,
            patch: { totalPlaytimeSeconds: prev + elapsedSec }
          });
        })
        .catch(() => undefined);
    }
  }
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send('launcher:state', snapshot);
    if (snapshot.status === 'error' && (!mainWindow.isVisible() || mainWindow.isMinimized())) {
      showMainWindow();
    }
  }
});

const defaultMinecraftRoot = path.join(userDataPath, '.minecraft');
const electronContentFetch = createElectronNetFetch();
const fullLauncher = new FullLauncherService({
  privateDirectory: path.join(desktopPaths.dataDir, 'launcher-private'),
  defaultMinecraftRoot,
  launcherSettingsPath: desktopPaths.launcherSettingsPath,
  instancesPath: desktopPaths.launcherInstancesPath,
  minecraftLauncher,
  safeStorage: safeStorageAdapter,
  contentFetch: electronContentFetch,
  isLegacyRepairActive: () =>
    Boolean(downloadManager && ['pending', 'downloading', 'verifying', 'paused'].includes(downloadManager.getSnapshot().status))
});

const senderHelpers = createTrustedSenderHelpers({
  getMainWindow: () => mainWindow,
  getManagedRendererTarget: (webContentsId) => managedRendererTargets.get(webContentsId),
  toLauncherIpcError
});

function emptyDownloadSnapshot(): DownloadQueueSnapshot {
  return { run: null, status: 'idle', tasks: [], totalBytes: 0, downloadedBytes: 0, logs: [] };
}

function replaceDownloadManager(manager: DownloadManager): void {
  if (downloadManager && downloadManagerSnapshotListener) {
    downloadManager.off('snapshot', downloadManagerSnapshotListener);
  }
  downloadManager = manager;
  downloadManagerSnapshotListener = (snapshot: DownloadQueueSnapshot) => {
    if (manager !== downloadManager) return;
    const activeRun = manager.getSnapshot().run;
    if (!snapshot.run || !activeRun || snapshot.run.runId !== activeRun.runId) return;
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('launcher:repair:progress', snapshot);
    }
  };
  manager.on('snapshot', downloadManagerSnapshotListener);
}

function parseRepairControl(
  payload: unknown,
  allowedStatuses: readonly DownloadQueueStatus[]
):
  | { ok: true; manager: DownloadManager; runId: string; snapshot: DownloadQueueSnapshot }
  | { ok: false; result: RepairRunOperationResult } {
  const snapshot = downloadManager?.getSnapshot() ?? emptyDownloadSnapshot();
  const runId = typeof (payload as { runId?: unknown } | undefined)?.runId === 'string'
    ? (payload as { runId: string }).runId
    : '';
  if (!repairRunIdentitySchema.shape.runId.safeParse(runId).success) {
    return { ok: false, result: repairRunFailure('invalid_run_id', '修复任务标识无效。', snapshot) };
  }
  if (!downloadManager) {
    return { ok: false, result: repairRunFailure('no_active_run', '当前没有可控制的修复任务。', snapshot) };
  }
  const errorCode = getRepairRunControlError(snapshot, runId, allowedStatuses);
  if (!errorCode) return { ok: true, manager: downloadManager, runId, snapshot };
  return { ok: false, result: repairRunFailure(errorCode, '当前修复任务状态不支持该操作。', snapshot) };
}

async function cancelRepairRun(payload: unknown): Promise<RepairRunOperationResult> {
  const control = parseRepairControl(payload, ['pending', 'downloading', 'verifying', 'paused', 'failed']);
  if (!control.ok) return control.result;
  try {
    return repairRunSuccess(control.manager.cancel());
  } catch {
    return repairRunFailure('operation_failed', '取消修复任务失败。', control.manager.getSnapshot());
  }
}

async function broadcastStatus(): Promise<void> {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
  mainWindow.webContents.send('launcher:state', minecraftLauncher.getSnapshot());
}

async function readJavaVersionIfAvailable(javaPath: string) {
  if (!javaPath.trim()) return undefined;
  try {
    return await readJavaVersion(javaPath, { timeoutMs: 4_000 });
  } catch {
    return undefined;
  }
}

async function countInstanceMods(minecraftRoot: string, versionId: string, hasMods: boolean): Promise<number> {
  if (!minecraftRoot || !versionId || !hasMods) return 0;
  try {
    const gameDir = (await fullLauncher.resolveInstanceGameDirectory({ minecraftRoot, versionId })).gameDir;
    const entries = await fs.readdir(path.join(gameDir, 'mods')).catch(() => [] as string[]);
    return entries.filter((name) => /\.jar(\.disabled)?$/i.test(name)).length;
  } catch {
    return 0;
  }
}

async function readLatestCrashReportText(minecraftRoot: string, versionId: string, gameDirectory?: string): Promise<string> {
  try {
    const reports = await listCrashReports({ minecraftRoot, versionId, gameDirectory, limit: 1 });
    if (!reports[0]) return '';
    const report = await readCrashReport({ minecraftRoot, versionId, gameDirectory, fileName: reports[0].fileName, maxChars: 80_000 });
    return report.content;
  } catch {
    return '';
  }
}

async function buildRuntimeDiagnostics(input: {
  settings: LauncherSettings;
  request: { minecraftRoot: string; versionId: string };
}) {
  const metadata = (await readInstanceMetadataStore(desktopPaths.launcherInstancesPath)).instances[input.request.versionId];
  const mergedSettings = mergeInstanceLaunchSettings(input.settings, metadata);
  const managedJava = await fullLauncher.readInstanceManagedJavaPath(input.request.minecraftRoot, input.request.versionId);
  const effectiveSettings = !metadata?.customJavaPath?.trim() && managedJava
    ? { ...mergedSettings, javaPath: managedJava }
    : mergedSettings;
  const javaRuntimes = await discoverJavaRuntimes({
    configuredJavaPath: effectiveSettings.javaPath,
    minecraftRoot: input.request.minecraftRoot
  }).catch(() => []);
  let gameDirectory: string | undefined;
  try {
    gameDirectory = (await fullLauncher.resolveInstanceGameDirectory(input.request)).gameDir;
  } catch {
    gameDirectory = (await fullLauncher.knownGameDirectories(input.request.minecraftRoot))[input.request.versionId];
  }
  const selectedVersion = await inspectVersionDirectory(input.request.minecraftRoot, input.request.versionId, gameDirectory).catch(() => undefined);
  const currentJavaVersion = await readJavaVersionIfAvailable(effectiveSettings.javaPath);
  const preLaunchCheck = await runPreLaunchHealthCheck({
    settings: effectiveSettings,
    dataDir: desktopPaths.dataDir,
    logsDir: desktopPaths.logsDir,
    selectedVersion,
    javaVersion: currentJavaVersion
  });
  return {
    javaRuntimes,
    currentJavaVersion,
    preLaunchCheck
  };
}

function createMainIpcContext() {
  return {
    desktopPaths,
    defaultMinecraftRoot,
    launcherSettingsPath: desktopPaths.launcherSettingsPath,
    launcherInstancesPath: desktopPaths.launcherInstancesPath,
    launchProfilesPath: desktopPaths.launchProfilesPath,
    downloadSourcesPath: desktopPaths.downloadSourcesPath,
    minecraftLauncher,
    fullLauncher,
    contentFetch: electronContentFetch,
    applyProxySettings: applyElectronProxyConfig,
    get mainWindow() { return mainWindow; },
    get quitCleanupPromise() { return quitCleanupPromise; },
    get activeRepairPlan() { return activeRepairPlan; },
    set activeRepairPlan(value: RepairPlan | undefined) { activeRepairPlan = value; },
    get downloadManager() { return downloadManager; },
    replaceDownloadManager,
    emptyDownloadSnapshot,
    parseRepairControl,
    cancelRepairRun,
    broadcastStatus,
    applyAfterLaunchAction,
    buildRuntimeDiagnostics,
    countInstanceMods,
    readJavaVersionIfAvailable,
    readLatestCrashReportText,
    getLiveLogs: () => [...liveLogLines],
    requireTrustedMainWindowFrame: senderHelpers.requireTrustedMainWindowFrame,
    withTrustedMainWindowIpcResult: senderHelpers.withTrustedMainWindowIpcResult,
    isMultiplayerEnabled: async (): Promise<boolean> => {
      try {
        const settings = await readLauncherSettings(desktopPaths.launcherSettingsPath);
        return settings.enableMultiplayer === true;
      } catch {
        return false;
      }
    },
    getMultiplayerHostPlayerName: async (): Promise<string> => {
      try {
        const catalog = await fullLauncher.accounts.getCatalog();
        const active = catalog.activeAccountId
          ? catalog.accounts.find((account) => account.id === catalog.activeAccountId)
          : undefined;
        if (active?.profile.name.trim()) return active.profile.name.trim();
      } catch {
        /* ignore */
      }
      try {
        const settings = await readLauncherSettings(desktopPaths.launcherSettingsPath);
        if (settings.playerName.trim()) return settings.playerName.trim();
      } catch {
        /* ignore */
      }
      return 'Player';
    }
  };
}

export type MainIpcContext = ReturnType<typeof createMainIpcContext>;

function registerIpc(): void {
  const ctx = createMainIpcContext();
  registerWindowIpc(ctx);
  registerFullLauncherIpc(ctx);
  registerLauncherIpc(ctx);
  registerLauncherInstancesIpc(ctx);
  registerLauncherExtrasIpc(ctx);
  registerLauncherProfilesIpc(ctx);
  registerLauncherRepairIpc(ctx);
  registerMultiplayerIpc(ctx);
  registerVoiceIpc(ctx);
}

async function createMainWindow(): Promise<BrowserWindow> {
  // Always resolve relative to compiled dist-desktop/apps/desktop/main/main.js
  // so both `electron .`, `electron dist-desktop/.../main.js`, and packaged builds resolve identically.
  const preloadPath = await resolveTrustedRuntimeFile({
    trustedRoot: desktopDistRoot,
    candidatePath: path.join(desktopDistRoot, 'preload', 'preload.cjs'),
    missingCode: 'PRELOAD_ENTRY_MISSING',
    unsafeCode: 'PRELOAD_ENTRY_UNTRUSTED'
  });

  const devUrl = selectDesktopDevServerUrl({
    isPackaged: app.isPackaged,
    readEnvironment: (name) => process.env[name]
  });
  const target = await resolveDesktopRendererLoadTarget({
    isPackaged: app.isPackaged,
    devServerUrl: devUrl,
    trustedRoot: desktopDistRoot,
    packagedRendererEntry: path.join(desktopDistRoot, 'renderer', 'index.html')
  });

  let initialTheme: LauncherSettings['theme'] = 'light';
  try {
    initialTheme = (await readLauncherSettings(desktopPaths.launcherSettingsPath)).theme ?? 'light';
  } catch {
    initialTheme = 'light';
  }
  const isDark = initialTheme === 'dark' || (initialTheme === 'system' && nativeTheme.shouldUseDarkColors);
  const windowIcon = resolveAppIconPath();

  const win = new BrowserWindow({
    title: 'CraftDeck',
    width: 1180,
    height: 740,
    minWidth: 940,
    minHeight: 620,
    frame: false,
    titleBarStyle: 'hidden',
    backgroundColor: isDark ? '#111318' : '#f2f4f7',
    ...(windowIcon ? { icon: windowIcon } : {}),
    show: false,
    webPreferences: createDesktopWebPreferences(preloadPath)
  });

  const emitMaximized = () => {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send('window:maximized-changed', win.isMaximized());
    }
  };
  win.on('maximize', emitMaximized);
  win.on('unmaximize', emitMaximized);

  // Never silently kill a running Minecraft game when the user closes the launcher window
  win.on('close', (event) => {
    if (!forceQuitRequested && minecraftLauncher.getSnapshot().status === 'running') {
      event.preventDefault();
      hideToTray();
    }
  });

  const contentsId = win.webContents.id;
  managedRendererTargets.set(contentsId, target);

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (!isDesktopNavigationAllowed(target, url, true)) {
      event.preventDefault();
    }
  });
  win.on('ready-to-show', () => {
    if (!win.isDestroyed()) win.show();
  });
  win.on('closed', () => {
    managedRendererTargets.delete(contentsId);
    if (mainWindow === win) {
      mainWindow = undefined;
      disposeVoiceIpc();
    }
  });

  mainWindow = win;
  if (target.kind === 'url') {
    await win.loadURL(target.url);
  } else {
    await win.loadFile(target.filePath);
  }
  return win;
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_event, commandLine) => {
    const payload = secondInstanceShortcutPayload(commandLine);
    if (payload && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(INSTANCE_SHORTCUT_SELECTION_CHANNEL, payload);
    }
    showMainWindow();
  });

  void app.whenReady().then(async () => {
    await fs.mkdir(desktopPaths.dataDir, { recursive: true });
    await fs.mkdir(defaultMinecraftRoot, { recursive: true });
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: applyDesktopContentSecurityPolicyHeader(details.responseHeaders)
      });
    });
    const isTrustedMainRequest = (webContents: Electron.WebContents | null | undefined, requestingUrl?: string): boolean => {
      if (!webContents || !mainWindow || mainWindow.isDestroyed() || webContents.id !== mainWindow.webContents.id) {
        return false;
      }
      if (!requestingUrl) return true;
      const target = managedRendererTargets.get(webContents.id);
      return target ? isDesktopNavigationAllowed(target, requestingUrl, true) : false;
    };
    session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
      const requestingUrl = (details as { requestingUrl?: string } | undefined)?.requestingUrl;
      if (!isTrustedMainRequest(webContents, requestingUrl)) {
        callback(false);
        return;
      }
      if (permission === 'clipboard-sanitized-write' || String(permission) === 'speaker-selection') {
        callback(true);
        return;
      }
      if (permission === 'media') {
        const mediaTypes = (details as { mediaTypes?: string[] } | undefined)?.mediaTypes;
        const audioOnly = Array.isArray(mediaTypes) && mediaTypes.length > 0 && mediaTypes.every((t) => t === 'audio');
        callback(audioOnly);
        return;
      }
      if (String(permission) === 'audioCapture') {
        callback(true);
        return;
      }
      callback(false);
    });
    session.defaultSession.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
      if (!isTrustedMainRequest(webContents, requestingOrigin || undefined)) {
        return false;
      }
      if (permission === 'clipboard-sanitized-write' || String(permission) === 'speaker-selection') {
        return true;
      }
      if (permission === 'media') {
        const mediaType = (details as { mediaType?: string } | undefined)?.mediaType;
        return mediaType === undefined || mediaType === 'audio';
      }
      return String(permission) === 'audioCapture';
    });
    session.defaultSession.setDevicePermissionHandler(() => false);
    const initialSettings = await readLauncherSettings(desktopPaths.launcherSettingsPath).catch(() => undefined);
    await applyElectronProxyConfig(initialSettings?.httpProxyUrl).catch(() => undefined);
    registerIpc();
    void fullLauncher.initialize().catch(() => undefined);
    await createMainWindow();
  }).catch((error) => {
    console.error('[CraftDeck] Failed to initialize main window:', error);
    app.exit(1);
  });
}

app.on('window-all-closed', () => {
  tray?.destroy();
  tray = undefined;
  disposeVoiceIpc();
  minecraftLauncher.stop();
  void downloadManager?.cancel();
  void disposeMultiplayerSession().catch(() => undefined);
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', (event) => {
  forceQuitRequested = true;
  if (quitCleanupComplete) return;
  event.preventDefault();
  if (quitCleanupPromise) return;
  tray?.destroy();
  tray = undefined;
  disposeVoiceIpc();
  let guardTimer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<void>((resolve) => {
    guardTimer = setTimeout(resolve, 12_000);
  });
  quitCleanupPromise = Promise.allSettled([
    Promise.race([downloadManager ? downloadManager.cancel() : Promise.resolve(), guard]),
    Promise.race([fullLauncher.dispose(), guard]),
    Promise.race([disposeMultiplayerSession(), guard])
  ]).then(() => undefined).finally(() => {
    if (guardTimer) clearTimeout(guardTimer);
    quitCleanupComplete = true;
    // Exit explicitly after cleanup so keep-alive HTTP sockets never leave a lingering process
    // that would block the single-instance lock on immediate relaunch.
    setImmediate(() => app.exit(0));
  });
});
