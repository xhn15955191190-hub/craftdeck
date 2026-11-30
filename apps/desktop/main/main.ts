import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, nativeTheme, safeStorage, session } from 'electron';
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
import { readInstanceMetadataStore } from '../../../src/launcher/instanceMetadata.js';
import { discoverJavaRuntimes, readJavaVersion } from '../../../src/launcher/javaRuntimeManager.js';
import type { LauncherSettings } from '../../../src/launcher/launcherSchemas.js';
import { readLauncherSettings } from '../../../src/launcher/launcherSettings.js';
import { listCrashReports, readCrashReport } from '../../../src/launcher/logManager.js';
import { MinecraftLauncher } from '../../../src/launcher/minecraftLauncher.js';
import { inspectVersionDirectory } from '../../../src/launcher/minecraftScanner.js';
import { runPreLaunchHealthCheck } from '../../../src/launcher/preLaunchHealthCheck.js';
import { applyDesktopContentSecurityPolicyHeader } from './ipc/cspPolicy.js';
import { registerFullLauncherIpc } from './ipc/fullLauncherIpc.js';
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
import { registerWindowIpc } from './ipc/windowIpc.js';

let mainWindow: BrowserWindow | undefined;
let quitCleanupPromise: Promise<void> | undefined;
let quitCleanupComplete = false;
let activeRepairPlan: RepairPlan | undefined;
let downloadManager: DownloadManager | undefined;
let downloadManagerSnapshotListener: ((snapshot: DownloadQueueSnapshot) => void) | undefined;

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
minecraftLauncher.on('output', (line: unknown) => {
  if (typeof line === 'string' && line) {
    void feedMultiplayerLogLineIfActive(line);
  }
});
minecraftLauncher.on('status', (snapshot) => {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send('launcher:state', snapshot);
  }
});

const defaultMinecraftRoot = path.join(userDataPath, '.minecraft');
const fullLauncher = new FullLauncherService({
  privateDirectory: path.join(desktopPaths.dataDir, 'launcher-private'),
  defaultMinecraftRoot,
  launcherSettingsPath: desktopPaths.launcherSettingsPath,
  instancesPath: desktopPaths.launcherInstancesPath,
  minecraftLauncher,
  safeStorage: safeStorageAdapter,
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
  const javaRuntimes = await discoverJavaRuntimes({ configuredJavaPath: mergedSettings.javaPath }).catch(() => []);
  let gameDirectory: string | undefined;
  try {
    gameDirectory = (await fullLauncher.resolveInstanceGameDirectory(input.request)).gameDir;
  } catch {
    gameDirectory = (await fullLauncher.knownGameDirectories(input.request.minecraftRoot))[input.request.versionId];
  }
  const selectedVersion = await inspectVersionDirectory(input.request.minecraftRoot, input.request.versionId, gameDirectory).catch(() => undefined);
  const currentJavaVersion = await readJavaVersionIfAvailable(mergedSettings.javaPath);
  const preLaunchCheck = await runPreLaunchHealthCheck({
    settings: mergedSettings,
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
    buildRuntimeDiagnostics,
    countInstanceMods,
    readJavaVersionIfAvailable,
    readLatestCrashReportText,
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
  registerLauncherProfilesIpc(ctx);
  registerLauncherRepairIpc(ctx);
  registerMultiplayerIpc(ctx);
}

async function createMainWindow(): Promise<BrowserWindow> {
  // Always resolve relative to compiled dist-desktop/apps/desktop/main/main.js
  // so both `electron .`, `electron dist-desktop/.../main.js`, and packaged builds resolve identically.
  const mainDir = path.dirname(fileURLToPath(import.meta.url));
  const desktopDistRoot = path.resolve(mainDir, '..');
  const appRoot = path.resolve(desktopDistRoot, '..', '..', '..');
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
  const iconCandidates = [
    path.join(appRoot, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    path.join(appRoot, 'assets', 'icon.png')
  ];
  const windowIcon = iconCandidates.find((candidate) => fsSync.existsSync(candidate));

  const win = new BrowserWindow({
    title: 'CraftDeck',
    width: 1080,
    height: 680,
    minWidth: 920,
    minHeight: 600,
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
    if (mainWindow === win) mainWindow = undefined;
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
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  void app.whenReady().then(async () => {
    await fs.mkdir(desktopPaths.dataDir, { recursive: true });
    await fs.mkdir(defaultMinecraftRoot, { recursive: true });
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: applyDesktopContentSecurityPolicyHeader(details.responseHeaders)
      });
    });
    registerIpc();
    void fullLauncher.initialize().catch(() => undefined);
    await createMainWindow();
  }).catch((error) => {
    console.error('[CraftDeck] Failed to initialize main window:', error);
    app.exit(1);
  });
}

app.on('window-all-closed', () => {
  minecraftLauncher.stop();
  void downloadManager?.cancel();
  void disposeMultiplayerSession().catch(() => undefined);
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', (event) => {
  if (quitCleanupComplete) return;
  event.preventDefault();
  if (quitCleanupPromise) return;
  let guardTimer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<void>((resolve) => {
    guardTimer = setTimeout(resolve, 12_000);
  });
  quitCleanupPromise = Promise.allSettled([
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
