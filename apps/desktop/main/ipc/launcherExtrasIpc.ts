import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { app, clipboard, ipcMain, nativeImage, shell } from 'electron';
import { validateLauncherModListRequest } from '../../../../src/desktop/ipcValidation.js';
import {
  checkLauncherUpdate,
  DEFAULT_UPDATE_REPO,
  downloadLauncherUpdateInstaller,
  isTrustedInstallerDownloadUrl,
  verifyDownloadedUpdateInstaller,
  type LauncherUpdateDownloadState
} from '../../../../src/launcher/appUpdater.js';
import { readConfigFileForEdit, saveConfigFile } from '../../../../src/launcher/configManager.js';
import {
  listSaveDatapacks,
  toggleSaveDatapack,
  trashSaveDatapack
} from '../../../../src/launcher/datapackManager.js';
import {
  ensureDefaultChineseLanguage,
  readGameOptions,
  saveGameOptions,
  type CommonGameOptionsPatch
} from '../../../../src/launcher/gameOptionsManager.js';
import {
  clearInstanceCover,
  readAllInstanceCoverDataUrls,
  saveInstanceCover
} from '../../../../src/launcher/instanceCoverManager.js';
import { mergeInstanceLaunchSettings } from '../../../../src/launcher/instanceManager.js';
import { readInstanceMetadataStore, updateInstanceMetadata, validateInstanceVersionId } from '../../../../src/launcher/instanceMetadata.js';
import {
  applyGlobalOptionsTemplate,
  readGlobalOptionsTemplateStatus,
  saveGlobalOptionsTemplate,
  syncInstanceAssets,
  type SyncCategory
} from '../../../../src/launcher/instanceSync.js';
import { discoverJavaRuntimes } from '../../../../src/launcher/javaRuntimeManager.js';
import { discoverMinecraftRoots } from '../../../../src/launcher/launcherDiscovery.js';
import {
  exportLauncherConfigBundle,
  importLauncherConfigBundle
} from '../../../../src/launcher/launcherConfigBackup.js';
import { readLauncherSettings, validateJavaPath } from '../../../../src/launcher/launcherSettings.js';
import { exportLaunchBatScript } from '../../../../src/launcher/launchScriptExporter.js';
import { scanInstalledMinecraftVersions } from '../../../../src/launcher/minecraftScanner.js';
import { parseInstalledVersion } from '../../../../src/launcher/versionParser.js';
import {
  deleteModPreset,
  listModPresets,
  saveModPreset
} from '../../../../src/launcher/modPresetManager.js';
import { testDownloadSourcesLatency } from '../../../../src/launcher/networkSpeedTest.js';
import {
  applyOfflineSkinResourcePack,
  clearOfflineSkin,
  getAccountSkin,
  saveOfflineSkin
} from '../../../../src/launcher/playerSkinManager.js';
import { getProcessMetrics } from '../../../../src/launcher/processMetrics.js';
import { reorderResourcePack, setResourcePackEnabled } from '../../../../src/launcher/resourcePackManager.js';
import { pickBestJavaRuntime, suggestMemorySettings } from '../../../../src/launcher/runtimeAdvisor.js';
import { exportWorldZip, getSavesDir, importWorldZip, updateSaveLevelDat, validateSaveFolderName, type SaveLevelDatPatch } from '../../../../src/launcher/saveManager.js';
import { resolveInside } from '../../../../src/launcher/streamingBackupZip.js';
import {
  getScreenshotsDir,
  listScreenshots,
  readScreenshotDataUrl,
  trashScreenshot,
  validateScreenshotFileName
} from '../../../../src/launcher/screenshotManager.js';
import {
  pingMinecraftServer,
  readFavoriteServers,
  removeFavoriteServer,
  upsertFavoriteServer
} from '../../../../src/launcher/serverListManager.js';
import {
  readInstanceServersDat,
  syncFavoriteServersToInstance
} from '../../../../src/launcher/serversDatManager.js';
import { classifyDropFiles } from '../../../../src/launcher/smartDropClassifier.js';
import {
  analyzeLauncherStorage,
  cleanStorageTarget,
  type StorageCleanTarget
} from '../../../../src/launcher/storageManager.js';
import type { MainIpcContext } from '../main.js';

export function registerLauncherExtrasIpc(ctx: MainIpcContext): void {
  const {
    contentFetch,
    desktopPaths,
    fullLauncher,
    getLiveLogs,
    launcherInstancesPath,
    launcherSettingsPath,
    minecraftLauncher,
    requireTrustedMainWindowFrame
  } = ctx;

  const serversStorePath = path.join(desktopPaths.dataDir, 'favorite-servers.json');
  const optionsTemplatePath = path.join(desktopPaths.dataDir, 'default-options.txt');
  const offlineSkinsDir = path.join(desktopPaths.dataDir, 'offline-skins');
  const skinCacheDir = path.join(desktopPaths.dataDir, 'skin-cache');
  const instanceCoversDir = path.join(desktopPaths.dataDir, 'instance-covers');
  const allBackupDirs = [
    desktopPaths.instanceBackupsDir,
    desktopPaths.saveBackupsDir,
    desktopPaths.resourcePackBackupsDir,
    desktopPaths.shaderPackBackupsDir,
    desktopPaths.configBackupsDir
  ];

  const resolveGameDir = async (minecraftRoot: string, versionId: string) =>
    (await fullLauncher.resolveInstanceGameDirectory({ minecraftRoot, versionId })).gameDir;

  // ---------- Live Runtime Logs ----------
  ipcMain.handle('launcher:logs:liveBuffer', (event) => {
    requireTrustedMainWindowFrame(event);
    return getLiveLogs();
  });

  // ---------- Favorite Servers & Quick Play Ping ----------
  ipcMain.handle('launcher:servers:list', async (event) => {
    requireTrustedMainWindowFrame(event);
    return readFavoriteServers(serversStorePath);
  });

  ipcMain.handle('launcher:servers:upsert', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    return upsertFavoriteServer(serversStorePath, {
      id: typeof raw.id === 'string' ? raw.id : undefined,
      name: typeof raw.name === 'string' ? raw.name : '',
      address: typeof raw.address === 'string' ? raw.address : '',
      preferredVersionId: typeof raw.preferredVersionId === 'string' ? raw.preferredVersionId : undefined
    });
  });

  ipcMain.handle('launcher:servers:remove', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const id = typeof (payload as { id?: unknown } | undefined)?.id === 'string'
      ? (payload as { id: string }).id
      : '';
    return removeFavoriteServer(serversStorePath, id);
  });

  ipcMain.handle('launcher:servers:ping', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const host = typeof raw.host === 'string' ? raw.host.trim().slice(0, 255) : '';
    const port = typeof raw.port === 'number' && Number.isInteger(raw.port) && raw.port >= 1 && raw.port <= 65535
      ? raw.port
      : 25565;
    if (!host || !/^[A-Za-z0-9._:-]+$/.test(host)) {
      return { online: false, host: '', port, error: '主机地址无效' };
    }
    return pingMinecraftServer(host, port);
  });

  // ---------- Screenshot Gallery ----------
  ipcMain.handle('launcher:screenshots:list', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const req = validateLauncherModListRequest(payload);
    const gameDirectory = await resolveGameDir(req.minecraftRoot, req.versionId);
    return listScreenshots({ ...req, gameDirectory });
  });

  ipcMain.handle('launcher:screenshots:read', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const req = validateLauncherModListRequest({ minecraftRoot: raw.minecraftRoot, versionId: raw.versionId });
    const fileName = validateScreenshotFileName(typeof raw.fileName === 'string' ? raw.fileName : '');
    const gameDirectory = await resolveGameDir(req.minecraftRoot, req.versionId);
    if (raw.thumbnail === true) {
      const fullPath = path.join(getScreenshotsDir(req.minecraftRoot, req.versionId, gameDirectory), fileName);
      const stat = await fs.stat(fullPath).catch(() => undefined);
      if (stat?.isFile()) {
        const img = nativeImage.createFromPath(fullPath);
        if (!img.isEmpty()) {
          const size = img.getSize();
          const resized = size.width > 420 ? img.resize({ width: 420 }) : img;
          const jpg = resized.toJPEG(80);
          return {
            fileName,
            dataUrl: `data:image/jpeg;base64,${jpg.toString('base64')}`,
            sizeBytes: stat.size
          };
        }
      }
    }
    return readScreenshotDataUrl({ ...req, gameDirectory, fileName });
  });

  ipcMain.handle('launcher:screenshots:copy', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const req = validateLauncherModListRequest({ minecraftRoot: raw.minecraftRoot, versionId: raw.versionId });
    const fileName = validateScreenshotFileName(typeof raw.fileName === 'string' ? raw.fileName : '');
    const gameDirectory = await resolveGameDir(req.minecraftRoot, req.versionId);
    const fullPath = path.join(getScreenshotsDir(req.minecraftRoot, req.versionId, gameDirectory), fileName);
    const image = nativeImage.createFromPath(fullPath);
    if (image.isEmpty()) throw new Error('无法读取该截图文件');
    clipboard.writeImage(image);
    return { copied: true };
  });

  ipcMain.handle('launcher:screenshots:reveal', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const req = validateLauncherModListRequest({ minecraftRoot: raw.minecraftRoot, versionId: raw.versionId });
    const fileName = validateScreenshotFileName(typeof raw.fileName === 'string' ? raw.fileName : '');
    const gameDirectory = await resolveGameDir(req.minecraftRoot, req.versionId);
    const fullPath = path.join(getScreenshotsDir(req.minecraftRoot, req.versionId, gameDirectory), fileName);
    shell.showItemInFolder(fullPath);
    return { revealed: true };
  });

  ipcMain.handle('launcher:screenshots:trash', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const req = validateLauncherModListRequest({ minecraftRoot: raw.minecraftRoot, versionId: raw.versionId });
    const fileName = validateScreenshotFileName(typeof raw.fileName === 'string' ? raw.fileName : '');
    const gameDirectory = await resolveGameDir(req.minecraftRoot, req.versionId);
    return trashScreenshot({ ...req, gameDirectory, fileName });
  });

  // ---------- Cross-Instance Asset Sync & Global options.txt Template ----------
  ipcMain.handle('launcher:instances:syncAssets', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return fullLauncher.withResourceMutation(async () => {
      const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const sourceReq = validateLauncherModListRequest({
        minecraftRoot: raw.minecraftRoot,
        versionId: raw.sourceVersionId
      });
      const targetReq = validateLauncherModListRequest({
        minecraftRoot: raw.minecraftRoot,
        versionId: raw.targetVersionId
      });
      const allowed = new Set<SyncCategory>(['options', 'shaderpacks', 'resourcepacks', 'mods']);
      const categories = (Array.isArray(raw.categories) ? raw.categories : [])
        .filter((c): c is SyncCategory => typeof c === 'string' && allowed.has(c as SyncCategory));
      if (!categories.length) throw new Error('请至少选择一项要同步的内容');
      const [sourceGameDir, targetGameDir] = await Promise.all([
        resolveGameDir(sourceReq.minecraftRoot, sourceReq.versionId),
        resolveGameDir(targetReq.minecraftRoot, targetReq.versionId)
      ]);
      return syncInstanceAssets({
        sourceGameDir,
        targetGameDir,
        categories,
        overwriteExisting: raw.overwriteExisting === true
      });
    });
  });

  ipcMain.handle('launcher:optionsTemplate:status', async (event) => {
    requireTrustedMainWindowFrame(event);
    return readGlobalOptionsTemplateStatus(optionsTemplatePath);
  });

  ipcMain.handle('launcher:optionsTemplate:save', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const req = validateLauncherModListRequest(payload);
    const gameDir = await resolveGameDir(req.minecraftRoot, req.versionId);
    return saveGlobalOptionsTemplate({ gameDir, templatePath: optionsTemplatePath });
  });

  ipcMain.handle('launcher:optionsTemplate:apply', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const req = validateLauncherModListRequest({ minecraftRoot: raw.minecraftRoot, versionId: raw.versionId });
    const gameDir = await resolveGameDir(req.minecraftRoot, req.versionId);
    return applyGlobalOptionsTemplate({
      gameDir,
      templatePath: optionsTemplatePath,
      overwrite: raw.overwrite === true
    });
  });

  // ---------- Save Datapacks Management ----------
  ipcMain.handle('launcher:datapacks:list', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const req = validateLauncherModListRequest({ minecraftRoot: raw.minecraftRoot, versionId: raw.versionId });
    const saveName = typeof raw.saveName === 'string' ? raw.saveName : '';
    const gameDirectory = await resolveGameDir(req.minecraftRoot, req.versionId);
    return listSaveDatapacks({ ...req, gameDirectory, saveName });
  });

  ipcMain.handle('launcher:datapacks:toggle', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return fullLauncher.withResourceMutation(async () => {
      const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const req = validateLauncherModListRequest({ minecraftRoot: raw.minecraftRoot, versionId: raw.versionId });
      const gameDirectory = await resolveGameDir(req.minecraftRoot, req.versionId);
      return toggleSaveDatapack({
        ...req,
        gameDirectory,
        saveName: typeof raw.saveName === 'string' ? raw.saveName : '',
        fileName: typeof raw.fileName === 'string' ? raw.fileName : '',
        enabled: raw.enabled === true
      });
    });
  });

  ipcMain.handle('launcher:datapacks:trash', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return fullLauncher.withResourceMutation(async () => {
      const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const req = validateLauncherModListRequest({ minecraftRoot: raw.minecraftRoot, versionId: raw.versionId });
      const gameDirectory = await resolveGameDir(req.minecraftRoot, req.versionId);
      return trashSaveDatapack({
        ...req,
        gameDirectory,
        saveName: typeof raw.saveName === 'string' ? raw.saveName : '',
        fileName: typeof raw.fileName === 'string' ? raw.fileName : ''
      });
    });
  });

  // ---------- Player Skins & Avatars ----------
  ipcMain.handle('launcher:skins:get', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const accountId = typeof raw.accountId === 'string' ? raw.accountId : '';
    const catalog = await fullLauncher.accounts.getCatalog().catch(() => null);
    const account = catalog?.accounts.find((a) => a.id === accountId);
    if (!account) return { accountId, source: 'none' as const };
    return getAccountSkin({
      skinsDir: offlineSkinsDir,
      skinCacheDir,
      accountId: account.id,
      provider: account.provider,
      profileId: account.profile.id,
      serverUrl: account.serverUrl
    });
  });

  ipcMain.handle('launcher:skins:setOffline', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const accountId = typeof raw.accountId === 'string' ? raw.accountId : '';
    const sourcePngPath = typeof raw.sourcePngPath === 'string' ? raw.sourcePngPath : '';
    return saveOfflineSkin({ skinsDir: offlineSkinsDir, accountId, sourcePngPath });
  });

  ipcMain.handle('launcher:skins:clearOffline', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const accountId = typeof raw.accountId === 'string' ? raw.accountId : '';
    await clearOfflineSkin({ skinsDir: offlineSkinsDir, accountId });
    return { cleared: true };
  });

  ipcMain.handle('launcher:skins:applyOfflinePack', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return fullLauncher.withResourceMutation(async () => {
      const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const req = validateLauncherModListRequest({ minecraftRoot: raw.minecraftRoot, versionId: raw.versionId });
      const accountId = typeof raw.accountId === 'string' ? raw.accountId : '';
      const playerName = typeof raw.playerName === 'string' && raw.playerName.trim() ? raw.playerName.trim() : 'Player';
      const gameDir = await resolveGameDir(req.minecraftRoot, req.versionId);
      const created = await applyOfflineSkinResourcePack({
        skinsDir: offlineSkinsDir,
        accountId,
        gameDir,
        playerName
      });
      await setResourcePackEnabled({
        minecraftRoot: req.minecraftRoot,
        versionId: req.versionId,
        gameDirectory: gameDir,
        packFileName: created.packFileName,
        enabled: true,
        backupDir: desktopPaths.resourcePackBackupsDir
      });
      return created;
    });
  });

  // ---------- Launcher Self-Update Checker & In-App Installer ----------
  const updatesDir = path.join(desktopPaths.dataDir, 'updates');
  let lastVerifiedUpdate: { version: string; downloadUrl: string } | null = null;
  let updateDownloadAbort: AbortController | null = null;
  let updateDownloadState: LauncherUpdateDownloadState = {
    status: 'idle',
    downloadedBytes: 0,
    totalBytes: 0,
    percent: 0
  };

  const emitUpdateDownloadState = (next: LauncherUpdateDownloadState) => {
    updateDownloadState = next;
    const win = ctx.mainWindow;
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send('launcher:updater:progress', next);
    }
  };

  ipcMain.handle('launcher:updater:check', async (event) => {
    requireTrustedMainWindowFrame(event);
    const res = await checkLauncherUpdate({
      currentVersion: app.getVersion() || '0.1.0',
      repoSlug: DEFAULT_UPDATE_REPO
    });
    if (res.hasUpdate && res.downloadUrl && isTrustedInstallerDownloadUrl(res.downloadUrl, DEFAULT_UPDATE_REPO)) {
      lastVerifiedUpdate = { version: res.latestVersion, downloadUrl: res.downloadUrl };
    }
    return res;
  });

  ipcMain.handle('launcher:updater:status', (event) => {
    requireTrustedMainWindowFrame(event);
    return updateDownloadState;
  });

  ipcMain.handle('launcher:updater:download', async (event) => {
    requireTrustedMainWindowFrame(event);
    if (updateDownloadState.status === 'downloading') {
      return updateDownloadState;
    }
    if (!lastVerifiedUpdate) {
      const checked = await checkLauncherUpdate({
        currentVersion: app.getVersion() || '0.1.0',
        repoSlug: DEFAULT_UPDATE_REPO
      });
      if (!checked.hasUpdate || !checked.downloadUrl || !isTrustedInstallerDownloadUrl(checked.downloadUrl, DEFAULT_UPDATE_REPO)) {
        throw new Error('当前没有可自动下载的 Windows 安装包更新');
      }
      lastVerifiedUpdate = { version: checked.latestVersion, downloadUrl: checked.downloadUrl };
    }

    const target = lastVerifiedUpdate;
    const ac = new AbortController();
    updateDownloadAbort = ac;
    emitUpdateDownloadState({
      status: 'downloading',
      version: target.version,
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0
    });

    try {
      const downloaded = await downloadLauncherUpdateInstaller({
        downloadUrl: target.downloadUrl,
        version: target.version,
        updatesDir,
        repoSlug: DEFAULT_UPDATE_REPO,
        signal: ac.signal,
        onProgress: ({ downloadedBytes, totalBytes, percent }) => {
          emitUpdateDownloadState({
            status: 'downloading',
            version: target.version,
            downloadedBytes,
            totalBytes,
            percent
          });
        }
      });
      emitUpdateDownloadState({
        status: 'ready',
        version: target.version,
        filePath: downloaded.filePath,
        downloadedBytes: downloaded.sizeBytes,
        totalBytes: downloaded.sizeBytes,
        percent: 100
      });
      return updateDownloadState;
    } catch (error) {
      const canceled = ac.signal.aborted;
      emitUpdateDownloadState({
        status: canceled ? 'canceled' : 'error',
        version: target.version,
        downloadedBytes: 0,
        totalBytes: 0,
        percent: 0,
        ...(canceled ? {} : { error: error instanceof Error ? error.message : '下载更新失败' })
      });
      if (canceled) return updateDownloadState;
      throw error;
    } finally {
      if (updateDownloadAbort === ac) updateDownloadAbort = null;
    }
  });

  ipcMain.handle('launcher:updater:cancel', (event) => {
    requireTrustedMainWindowFrame(event);
    if (updateDownloadAbort) {
      updateDownloadAbort.abort();
      updateDownloadAbort = null;
    }
    emitUpdateDownloadState({
      status: 'canceled',
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0
    });
    return updateDownloadState;
  });

  ipcMain.handle('launcher:updater:install', async (event) => {
    requireTrustedMainWindowFrame(event);
    if (process.platform !== 'win32') {
      throw new Error('应用内安装器仅支持 Windows');
    }
    if (updateDownloadState.status !== 'ready' || !updateDownloadState.filePath) {
      throw new Error('请先完成新版安装包下载');
    }
    const verifiedPath = await verifyDownloadedUpdateInstaller(updateDownloadState.filePath, updatesDir);
    const child = spawn(verifiedPath, [], {
      detached: true,
      stdio: 'ignore',
      shell: false
    });
    child.unref();
    setTimeout(() => {
      app.quit();
    }, 350);
    return { launched: true, filePath: verifiedPath };
  });

  // ---------- Visual Game Options (options.txt) ----------
  ipcMain.handle('launcher:gameOptions:read', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const req = validateLauncherModListRequest(payload);
    const gameDir = await resolveGameDir(req.minecraftRoot, req.versionId);
    return readGameOptions(gameDir);
  });

  ipcMain.handle('launcher:gameOptions:save', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return fullLauncher.withResourceMutation(async () => {
      const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const req = validateLauncherModListRequest({ minecraftRoot: raw.minecraftRoot, versionId: raw.versionId });
      const gameDir = await resolveGameDir(req.minecraftRoot, req.versionId);
      const patchRaw = (raw.patch && typeof raw.patch === 'object' ? raw.patch : {}) as Record<string, unknown>;
      const patch: CommonGameOptionsPatch = {};
      if (typeof patchRaw.lang === 'string') patch.lang = patchRaw.lang;
      if (typeof patchRaw.renderDistance === 'number') patch.renderDistance = patchRaw.renderDistance;
      if (typeof patchRaw.maxFps === 'number') patch.maxFps = patchRaw.maxFps;
      if (typeof patchRaw.fovDegrees === 'number') patch.fovDegrees = patchRaw.fovDegrees;
      if (typeof patchRaw.fullscreen === 'boolean') patch.fullscreen = patchRaw.fullscreen;
      if (typeof patchRaw.skipTutorial === 'boolean') patch.skipTutorial = patchRaw.skipTutorial;
      return saveGameOptions(gameDir, patch);
    });
  });

  ipcMain.handle('launcher:gameOptions:ensureChinese', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return fullLauncher.withResourceMutation(async () => {
      const req = validateLauncherModListRequest(payload);
      const gameDir = await resolveGameDir(req.minecraftRoot, req.versionId);
      return ensureDefaultChineseLanguage(gameDir);
    });
  });

  // ---------- In-App Config Editor (with auto-backup) ----------
  ipcMain.handle('launcher:configs:readForEdit', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const req = validateLauncherModListRequest({ minecraftRoot: raw.minecraftRoot, versionId: raw.versionId });
    const relativePath = typeof raw.relativePath === 'string' ? raw.relativePath : '';
    const gameDirectory = await resolveGameDir(req.minecraftRoot, req.versionId);
    return readConfigFileForEdit({ ...req, gameDirectory, relativePath });
  });

  ipcMain.handle('launcher:configs:save', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return fullLauncher.withResourceMutation(async () => {
      const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const req = validateLauncherModListRequest({ minecraftRoot: raw.minecraftRoot, versionId: raw.versionId });
      const relativePath = typeof raw.relativePath === 'string' ? raw.relativePath : '';
      const content = typeof raw.content === 'string' ? raw.content : '';
      const gameDirectory = await resolveGameDir(req.minecraftRoot, req.versionId);
      return saveConfigFile({
        ...req,
        gameDirectory,
        relativePath,
        content,
        backupDir: desktopPaths.configBackupsDir
      });
    });
  });

  // ---------- Disk Storage Analysis & Cleaner ----------
  ipcMain.handle('launcher:storage:analyze', async (event, payload?: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const settings = await readLauncherSettings(launcherSettingsPath).catch(() => null);
    const minecraftRoot = (typeof raw.minecraftRoot === 'string' && raw.minecraftRoot.trim())
      || settings?.minecraftRoot
      || '';
    const knownDirs = minecraftRoot ? await fullLauncher.knownGameDirectories(minecraftRoot).catch(() => ({})) : {};
    const scanned = minecraftRoot
      ? await scanInstalledMinecraftVersions({ minecraftRoot, gameDirectories: knownDirs }).catch(() => [])
      : [];
    const instances = await Promise.all(
      scanned.map(async (inst) => {
        const gameDir = await resolveGameDir(minecraftRoot, inst.versionId).catch(() => inst.versionPath);
        return { versionId: inst.versionId, gameDir };
      })
    );
    return analyzeLauncherStorage({
      minecraftRoot,
      instances,
      backupDirs: allBackupDirs
    });
  });

  ipcMain.handle('launcher:storage:clean', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return fullLauncher.withResourceMutation(async () => {
      const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const target = raw.target;
      if (target !== 'trash' && target !== 'logs' && target !== 'backups') {
        throw new Error('不支持的清理类型');
      }
      const settings = await readLauncherSettings(launcherSettingsPath).catch(() => null);
      const minecraftRoot = settings?.minecraftRoot || ctx.defaultMinecraftRoot || '';
      if (!minecraftRoot) throw new Error('游戏目录未配置');
      const knownDirs = minecraftRoot ? await fullLauncher.knownGameDirectories(minecraftRoot).catch(() => ({})) : {};
      const scanned = minecraftRoot
        ? await scanInstalledMinecraftVersions({ minecraftRoot, gameDirectories: knownDirs }).catch(() => [])
        : [];
      const gameDirs = await Promise.all(
        scanned.map((inst) => resolveGameDir(minecraftRoot, inst.versionId).catch(() => inst.versionPath))
      );
      return cleanStorageTarget({
        minecraftRoot,
        gameDirs,
        backupDirs: allBackupDirs,
        target: target as StorageCleanTarget
      });
    });
  });

  // ---------- Auto-Discover Legacy Launcher .minecraft Directories ----------
  ipcMain.handle('launcher:roots:discover', async (event, payload?: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const settings = await readLauncherSettings(launcherSettingsPath).catch(() => null);
    const currentRoot = (typeof raw.currentRoot === 'string' && raw.currentRoot.trim()) || settings?.minecraftRoot || '';
    return discoverMinecraftRoots({ currentRoot });
  });

  // ---------- Smart Memory Recommendation ----------
  ipcMain.handle('launcher:memory:recommend', (event, payload?: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const modCount = typeof raw.modCount === 'number' && Number.isFinite(raw.modCount) ? Math.max(0, Math.floor(raw.modCount)) : 0;
    const isModpack = raw.isModpack === true || modCount > 0;
    return suggestMemorySettings({ isModpack, modCount });
  });

  // ---------- Instance Custom Cover Images ----------
  ipcMain.handle('launcher:instances:cover:readAll', async (event, payload?: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const versionIds = Array.isArray(raw.versionIds)
      ? raw.versionIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      : [];
    return readAllInstanceCoverDataUrls({ coversDir: instanceCoversDir, versionIds });
  });

  ipcMain.handle('launcher:instances:cover:set', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const versionId = validateInstanceVersionId(typeof raw.versionId === 'string' ? raw.versionId.trim() : '');
    const sourceImagePath = typeof raw.sourceImagePath === 'string' ? raw.sourceImagePath.trim() : '';
    if (!sourceImagePath) throw new Error('请选择有效的实例与封面图片');
    const saved = await saveInstanceCover({ coversDir: instanceCoversDir, versionId, sourceImagePath });
    await updateInstanceMetadata({
      metadataPath: launcherInstancesPath,
      versionId,
      patch: { iconPath: saved.coverPath }
    }).catch(() => undefined);
    return saved;
  });

  ipcMain.handle('launcher:instances:cover:setFromScreenshot', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const req = validateLauncherModListRequest({ minecraftRoot: raw.minecraftRoot, versionId: raw.versionId });
    const fileName = validateScreenshotFileName(typeof raw.fileName === 'string' ? raw.fileName : '');
    const gameDirectory = await resolveGameDir(req.minecraftRoot, req.versionId);
    const sourceImagePath = path.join(getScreenshotsDir(req.minecraftRoot, req.versionId, gameDirectory), fileName);
    const saved = await saveInstanceCover({ coversDir: instanceCoversDir, versionId: req.versionId, sourceImagePath });
    await updateInstanceMetadata({
      metadataPath: launcherInstancesPath,
      versionId: req.versionId,
      patch: { iconPath: saved.coverPath }
    }).catch(() => undefined);
    return saved;
  });

  ipcMain.handle('launcher:instances:cover:clear', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const versionId = validateInstanceVersionId(typeof raw.versionId === 'string' ? raw.versionId.trim() : '');
    await clearInstanceCover({ coversDir: instanceCoversDir, versionId });
    await updateInstanceMetadata({
      metadataPath: launcherInstancesPath,
      versionId,
      patch: { iconPath: '' }
    }).catch(() => undefined);
    return { cleared: true };
  });

  // ---------- servers.dat Bidirectional Sync ----------
  ipcMain.handle('launcher:servers:importFromInstance', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const req = validateLauncherModListRequest(payload);
    const gameDir = await resolveGameDir(req.minecraftRoot, req.versionId);
    const datEntries = await readInstanceServersDat(gameDir);
    const existing = await readFavoriteServers(serversStorePath);
    const existingKeys = new Set(existing.map((s) => `${s.host.toLowerCase()}:${s.port}`));
    let importedCount = 0;
    let latest = existing;
    for (const item of datEntries) {
      const key = `${item.host.toLowerCase()}:${item.port}`;
      if (existingKeys.has(key)) continue;
      existingKeys.add(key);
      latest = await upsertFavoriteServer(serversStorePath, {
        name: item.name,
        address: item.port === 25565 ? item.host : `${item.host}:${item.port}`,
        preferredVersionId: req.versionId
      });
      importedCount += 1;
    }
    return { importedCount, foundCount: datEntries.length, servers: latest };
  });

  ipcMain.handle('launcher:servers:syncToInstance', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return fullLauncher.withResourceMutation(async () => {
      const req = validateLauncherModListRequest(payload);
      const gameDir = await resolveGameDir(req.minecraftRoot, req.versionId);
      const favorites = await readFavoriteServers(serversStorePath);
      return syncFavoriteServersToInstance({ gameDir, favorites });
    });
  });

  // ---------- Mod Toggle Presets ----------
  ipcMain.handle('launcher:modPresets:list', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const req = validateLauncherModListRequest(payload);
    const gameDir = await resolveGameDir(req.minecraftRoot, req.versionId);
    return listModPresets(gameDir);
  });

  ipcMain.handle('launcher:modPresets:save', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const req = validateLauncherModListRequest({ minecraftRoot: raw.minecraftRoot, versionId: raw.versionId });
    const gameDir = await resolveGameDir(req.minecraftRoot, req.versionId);
    const name = typeof raw.name === 'string' ? raw.name : '';
    const enabledFiles = Array.isArray(raw.enabledFiles)
      ? raw.enabledFiles.filter((f): f is string => typeof f === 'string')
      : [];
    return saveModPreset({ gameDir, name, enabledFiles });
  });

  ipcMain.handle('launcher:modPresets:delete', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const req = validateLauncherModListRequest({ minecraftRoot: raw.minecraftRoot, versionId: raw.versionId });
    const gameDir = await resolveGameDir(req.minecraftRoot, req.versionId);
    const presetId = typeof raw.presetId === 'string' ? raw.presetId : '';
    return deleteModPreset({ gameDir, presetId });
  });

  // ---------- Download Source Latency Speed Test ----------
  ipcMain.handle('launcher:network:speedTest', async (event) => {
    requireTrustedMainWindowFrame(event);
    return testDownloadSourcesLatency({ fetcher: contentFetch });
  });

  const validateSafeExportPath = (rawPath: string, expectedExt: '.zip' | '.bat'): string => {
    const trimmed = rawPath.trim();
    if (!trimmed || trimmed.includes('\0') || /^(\\\\|\/\/)/.test(trimmed) || !path.isAbsolute(trimmed)) {
      throw new Error('导出路径必须为有效的本地绝对路径');
    }
    const resolved = path.resolve(trimmed);
    if (!resolved.toLowerCase().endsWith(expectedExt)) {
      throw new Error(`导出文件扩展名必须为 ${expectedExt}`);
    }
    const lower = resolved.toLowerCase();
    const dataDirLower = path.resolve(desktopPaths.dataDir).toLowerCase();
    if (lower === dataDirLower || lower.startsWith(`${dataDirLower}${path.sep}`)) {
      throw new Error('禁止导出到启动器内部数据目录');
    }
    if (lower.includes(`${path.sep}start menu${path.sep}programs${path.sep}startup${path.sep}`)) {
      throw new Error('禁止导出到系统启动项目录');
    }
    return resolved;
  };

  // ---------- CraftDeck Config Bundle Backup & Migration ----------
  ipcMain.handle('launcher:configBundle:export', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const outputPath = validateSafeExportPath(typeof raw.outputPath === 'string' ? raw.outputPath : '', '.zip');
    return exportLauncherConfigBundle({ dataDir: desktopPaths.dataDir, outputPath });
  });

  ipcMain.handle('launcher:configBundle:import', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return fullLauncher.withAccountMutation(async () => {
      const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const bundlePath = typeof raw.bundlePath === 'string' ? raw.bundlePath.trim() : '';
      if (!bundlePath) throw new Error('请选择要导入的配置备份文件');
      return importLauncherConfigBundle({ dataDir: desktopPaths.dataDir, bundlePath });
    });
  });

  // ---------- Universal Smart Drop Classifier ----------
  ipcMain.handle('launcher:smartDrop:classify', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const filePaths = Array.isArray(raw.filePaths)
      ? raw.filePaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      : [];
    return classifyDropFiles(filePaths);
  });

  // ---------- Third-Party Map ZIP Import / Standard World Export ----------
  ipcMain.handle('launcher:saves:importWorldZip', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return fullLauncher.withResourceMutation(async () => {
      const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const req = validateLauncherModListRequest({ minecraftRoot: raw.minecraftRoot, versionId: raw.versionId });
      const zipPath = typeof raw.zipPath === 'string' ? raw.zipPath.trim() : '';
      const worldName = typeof raw.worldName === 'string' ? raw.worldName : undefined;
      if (!zipPath) throw new Error('请选择要导入的地图压缩包 (.zip)');
      const gameDirectory = await resolveGameDir(req.minecraftRoot, req.versionId);
      return importWorldZip({ ...req, gameDirectory, zipPath, worldName });
    });
  });

  ipcMain.handle('launcher:saves:exportWorldZip', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const req = validateLauncherModListRequest({ minecraftRoot: raw.minecraftRoot, versionId: raw.versionId });
    const saveName = validateSaveFolderName(typeof raw.saveName === 'string' ? raw.saveName : '');
    const outputPath = validateSafeExportPath(typeof raw.outputPath === 'string' ? raw.outputPath : '', '.zip');
    const gameDirectory = await resolveGameDir(req.minecraftRoot, req.versionId);
    return exportWorldZip({ ...req, gameDirectory, saveName, outputPath });
  });

  ipcMain.handle('launcher:saves:updateLevelDat', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return fullLauncher.withResourceMutation(async () => {
      const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const req = validateLauncherModListRequest({ minecraftRoot: raw.minecraftRoot, versionId: raw.versionId });
      const saveName = typeof raw.saveName === 'string' ? raw.saveName.trim() : '';
      const patchRaw = (raw.patch && typeof raw.patch === 'object' ? raw.patch : {}) as Record<string, unknown>;
      const patch: SaveLevelDatPatch = {};
      if (typeof patchRaw.levelName === 'string') patch.levelName = patchRaw.levelName;
      if (patchRaw.gameType === 0 || patchRaw.gameType === 1 || patchRaw.gameType === 2 || patchRaw.gameType === 3) {
        patch.gameType = patchRaw.gameType;
      }
      if (typeof patchRaw.allowCommands === 'boolean') patch.allowCommands = patchRaw.allowCommands;
      if (typeof patchRaw.hardcore === 'boolean') patch.hardcore = patchRaw.hardcore;
      if (patchRaw.clearWeather === true) patch.clearWeather = true;
      const gameDirectory = await resolveGameDir(req.minecraftRoot, req.versionId);
      return updateSaveLevelDat({ ...req, gameDirectory, saveName, patch });
    });
  });

  ipcMain.handle('launcher:system:openGraphicsSettings', async (event, payload?: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const rawJavaPath = typeof raw.javaPath === 'string' ? raw.javaPath.trim() : '';
    let copiedJavaPath = false;
    if (rawJavaPath) {
      try {
        const verifiedJava = validateJavaPath(rawJavaPath);
        clipboard.writeText(verifiedJava);
        copiedJavaPath = true;
      } catch {
        /* ignore invalid javaPath so arbitrary text is never written to clipboard */
      }
    }
    if (process.platform === 'win32') {
      await shell.openExternal('ms-settings:display-advancedgraphics');
      return { opened: true, copiedJavaPath };
    }
    return { opened: false, copiedJavaPath };
  });

  ipcMain.handle('launcher:datapacks:importLocal', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return fullLauncher.withResourceMutation(async () => {
      const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const req = validateLauncherModListRequest({ minecraftRoot: raw.minecraftRoot, versionId: raw.versionId });
      const saveName = validateSaveFolderName(typeof raw.saveName === 'string' ? raw.saveName : '');
      const filePath = typeof raw.filePath === 'string' ? raw.filePath.trim() : '';
      if (!filePath || filePath.includes('\0') || /^(\\\\|\/\/)/.test(filePath) || !filePath.toLowerCase().endsWith('.zip')) {
        throw new Error('仅支持导入本地 .zip 格式数据包');
      }
      const srcStat = await fs.lstat(filePath);
      if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
        throw new Error('数据包必须为有效的本地文件');
      }
      const gameDirectory = await resolveGameDir(req.minecraftRoot, req.versionId);
      const saveDir = path.join(getSavesDir(req.minecraftRoot, req.versionId, gameDirectory), saveName);
      const saveStat = await fs.lstat(saveDir).catch(() => null);
      if (!saveStat || saveStat.isSymbolicLink() || !saveStat.isDirectory()) {
        throw new Error(`目标存档不存在：${saveName}`);
      }
      const dpDir = path.join(saveDir, 'datapacks');
      await fs.mkdir(dpDir, { recursive: true });
      const destName = path.basename(filePath);
      const destPath = resolveInside(dpDir, destName);
      try {
        await fs.copyFile(filePath, destPath, fsConstants.COPYFILE_EXCL);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
          throw new Error(`数据包已存在：${destName}`);
        }
        throw error;
      }
      return { fileName: destName, destPath };
    });
  });

  // ---------- Resource Pack Priority Reordering ----------
  ipcMain.handle('launcher:resourcePacks:reorder', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return fullLauncher.withResourceMutation(async () => {
      const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const req = validateLauncherModListRequest({ minecraftRoot: raw.minecraftRoot, versionId: raw.versionId });
      const fileName = typeof raw.fileName === 'string' ? raw.fileName : '';
      const direction = raw.direction === 'up' || raw.direction === 'down' ? raw.direction : null;
      if (!direction) throw new Error('移动方向无效');
      const gameDirectory = await resolveGameDir(req.minecraftRoot, req.versionId);
      return reorderResourcePack({
        ...req,
        gameDirectory,
        packFileName: fileName,
        direction,
        backupDir: desktopPaths.resourcePackBackupsDir
      });
    });
  });

  // ---------- Live Game Process Metrics ----------
  ipcMain.handle('launcher:runtime:processStats', async (event) => {
    requireTrustedMainWindowFrame(event);
    const snap = minecraftLauncher.getSnapshot();
    if (snap.status !== 'running' || !snap.pid) return null;
    return getProcessMetrics(snap.pid, snap.startedAt);
  });

  // ---------- Standalone .bat Launch Script Export ----------
  ipcMain.handle('launcher:instances:exportBat', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const req = validateLauncherModListRequest({ minecraftRoot: raw.minecraftRoot, versionId: raw.versionId });
    const outputPath = validateSafeExportPath(typeof raw.outputPath === 'string' ? raw.outputPath : '', '.bat');
    const settings = await readLauncherSettings(launcherSettingsPath);
    const metadata = (await readInstanceMetadataStore(launcherInstancesPath)).instances[req.versionId];
    const version = await parseInstalledVersion(req.minecraftRoot, req.versionId);
    const managedJava = await fullLauncher.readInstanceManagedJavaPath(req.minecraftRoot, req.versionId);
    const merged = mergeInstanceLaunchSettings(
      { ...settings, minecraftRoot: req.minecraftRoot, selectedVersionId: req.versionId },
      metadata
    );
    let javaPath = metadata?.customJavaPath?.trim() || managedJava || merged.javaPath;
    if (!javaPath) {
      const discovered = await discoverJavaRuntimes({ minecraftRoot: req.minecraftRoot }).catch(() => []);
      javaPath = pickBestJavaRuntime(version.minecraftVersion, discovered, version.requiredJavaMajor)?.path ?? '';
    }
    if (!javaPath) throw new Error('未检测到可用 Java，无法导出启动脚本');
    const gameDirectory = await resolveGameDir(req.minecraftRoot, req.versionId);
    return exportLaunchBatScript({
      minecraftRoot: req.minecraftRoot,
      version,
      settings: { ...merged, javaPath },
      gameDirectory,
      outputPath,
      instanceLabel: metadata?.displayName?.trim() || req.versionId
    });
  });
}
