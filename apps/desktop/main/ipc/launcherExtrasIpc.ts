import path from 'node:path';
import { app, clipboard, ipcMain, nativeImage, shell } from 'electron';
import { validateLauncherModListRequest } from '../../../../src/desktop/ipcValidation.js';
import { checkLauncherUpdate } from '../../../../src/launcher/appUpdater.js';
import {
  listSaveDatapacks,
  toggleSaveDatapack,
  trashSaveDatapack
} from '../../../../src/launcher/datapackManager.js';
import {
  applyGlobalOptionsTemplate,
  readGlobalOptionsTemplateStatus,
  saveGlobalOptionsTemplate,
  syncInstanceAssets,
  type SyncCategory
} from '../../../../src/launcher/instanceSync.js';
import {
  applyOfflineSkinResourcePack,
  clearOfflineSkin,
  getAccountSkin,
  saveOfflineSkin
} from '../../../../src/launcher/playerSkinManager.js';
import { setResourcePackEnabled } from '../../../../src/launcher/resourcePackManager.js';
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
import type { MainIpcContext } from '../main.js';

export function registerLauncherExtrasIpc(ctx: MainIpcContext): void {
  const {
    desktopPaths,
    fullLauncher,
    getLiveLogs,
    requireTrustedMainWindowFrame
  } = ctx;

  const serversStorePath = path.join(desktopPaths.dataDir, 'favorite-servers.json');
  const optionsTemplatePath = path.join(desktopPaths.dataDir, 'default-options.txt');
  const offlineSkinsDir = path.join(desktopPaths.dataDir, 'offline-skins');
  const skinCacheDir = path.join(desktopPaths.dataDir, 'skin-cache');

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
    const host = typeof raw.host === 'string' ? raw.host.trim() : '';
    const port = typeof raw.port === 'number' && Number.isInteger(raw.port) ? raw.port : 25565;
    if (!host) return { online: false, host: '', port, error: '主机地址为空' };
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

  // ---------- Launcher Self-Update Checker ----------
  ipcMain.handle('launcher:updater:check', async (event, payload?: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const repoSlug = typeof raw.repoSlug === 'string' ? raw.repoSlug : undefined;
    return checkLauncherUpdate({
      currentVersion: app.getVersion() || '0.1.0',
      repoSlug
    });
  });
}
