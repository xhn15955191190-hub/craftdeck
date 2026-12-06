import { app, ipcMain, shell } from 'electron';
import {
  validateLauncherConfigFileRequest,
  validateLauncherCopyInstanceRequest,
  validateLauncherInstanceBackupRequest,
  validateLauncherInstanceExportRequest,
  validateLauncherInstanceMetadataRequest,
  validateLauncherInstanceRestoreRequest,
  validateLauncherModListRequest,
  validateLauncherModRestoreRequest,
  validateLauncherModToggleRequest,
  validateLauncherModTrashRequest,
  validateLauncherPackToggleRequest,
  validateLauncherProbePathsRequest,
  validateLauncherSaveBackupRequest,
  validateLauncherSaveCopyRequest,
  validateLauncherSaveDeleteRequest,
  validateLauncherSaveRestoreRequest,
  validateLauncherTrashInstanceRequest
} from '../../../../src/desktop/ipcValidation.js';
import {
  backupConfigFile,
  listConfigFiles,
  previewConfigFile
} from '../../../../src/launcher/configManager.js';
import { createInstanceBackup, restoreInstanceBackup } from '../../../../src/launcher/instanceBackup.js';
import { copyInstance, moveInstanceToTrash } from '../../../../src/launcher/instanceManager.js';
import { readInstanceMetadataStore, updateInstanceMetadata } from '../../../../src/launcher/instanceMetadata.js';
import {
  detectDuplicateMods,
  listInstanceMods,
  listTrashedInstanceMods,
  restoreInstanceMod,
  setModEnabled,
  trashInstanceMod
} from '../../../../src/launcher/modManager.js';
import { checkInstanceModUpdates } from '../../../../src/launcher/modUpdateChecker.js';
import { exportInstanceAsMrpack } from '../../../../src/launcher/modpackExport.js';
import {
  backupResourcePack,
  listResourcePacks,
  setResourcePackEnabled
} from '../../../../src/launcher/resourcePackManager.js';
import {
  copySave,
  createSaveBackup,
  listSaves,
  moveSaveToTrash,
  restoreSaveBackup
} from '../../../../src/launcher/saveManager.js';
import { backupShaderPack, listShaderPacks, setShaderPackEnabled } from '../../../../src/launcher/shaderPackManager.js';
import { readJavaVersion } from '../../../../src/launcher/javaRuntimeManager.js';
import {
  InstanceShortcutError,
  createStartupInstanceSelection,
  planInstanceShortcut,
  validateInstanceShortcutRequest
} from '../../../../src/desktop/instanceShortcut.js';
import fsSync from 'node:fs';
import { copyFile, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { MainIpcContext } from '../main.js';

const javaProbesInFlight = new Map<string, Promise<{ version: string; major: number }>>();

function probeJavaVersion(javaPath: string): Promise<{ version: string; major: number }> {
  const key = path.resolve(javaPath);
  const existing = javaProbesInFlight.get(key);
  if (existing) return existing;
  const pending = readJavaVersion(javaPath, { timeoutMs: 5_000 })
    .then((info) => ({ version: info.version, major: info.major }))
    .finally(() => { javaProbesInFlight.delete(key); });
  javaProbesInFlight.set(key, pending);
  return pending;
}

export function registerLauncherInstancesIpc(ctx: MainIpcContext): void {
  const {
    broadcastStatus,
    desktopPaths,
    fullLauncher,
    launcherInstancesPath,
    requireTrustedMainWindowFrame
  } = ctx;

  const resource = <T>(action: () => Promise<T>) => fullLauncher.withResourceMutation(action);
  const resourceLocation = async <T extends { minecraftRoot: string; versionId: string }>(request: T) => ({
    ...request,
    gameDirectory: (await fullLauncher.resolveInstanceGameDirectory(request)).gameDir
  });

  ipcMain.handle('launcher:instances:metadata:read', async (event) => {
    requireTrustedMainWindowFrame(event);
    return readInstanceMetadataStore(launcherInstancesPath);
  });

  ipcMain.handle('launcher:instances:metadata:update', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return resource(async () => {
      const request = validateLauncherInstanceMetadataRequest(payload);
      const result = await updateInstanceMetadata({
        metadataPath: launcherInstancesPath,
        versionId: request.versionId,
        patch: request.patch
      });
      await broadcastStatus();
      return result;
    });
  });

  ipcMain.handle('launcher:instances:copy', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return resource(async () => {
      const request = validateLauncherCopyInstanceRequest(payload);
      const result = await copyInstance({
        ...request,
        metadataPath: launcherInstancesPath
      });
      await broadcastStatus();
      return result;
    });
  });

  ipcMain.handle('launcher:instances:trash', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return resource(async () => {
      const request = validateLauncherTrashInstanceRequest(payload);
      const result = await moveInstanceToTrash({
        ...request,
        metadataPath: launcherInstancesPath
      });
      await fullLauncher.clearGameDirectory(request.minecraftRoot, request.versionId).catch(() => undefined);
      await broadcastStatus();
      return result;
    });
  });

  ipcMain.handle('launcher:instances:backup', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return resource(async () => {
      const request = validateLauncherInstanceBackupRequest(payload);
      let gameDirectory: string | undefined;
      try {
        gameDirectory = (await fullLauncher.resolveInstanceGameDirectory(request)).gameDir;
      } catch {
        gameDirectory = undefined;
      }
      const result = await createInstanceBackup({
        ...request,
        gameDirectory,
        backupDir: desktopPaths.instanceBackupsDir
      });
      await broadcastStatus();
      return result;
    });
  });

  ipcMain.handle('launcher:instances:restore', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return resource(async () => {
      const request = validateLauncherInstanceRestoreRequest(payload);
      const result = await restoreInstanceBackup(request);
      const restoredId = (result as { versionId?: string }).versionId ?? request.restoreVersionId;
      if (restoredId) {
        await fullLauncher.clearGameDirectory(request.minecraftRoot, restoredId).catch(() => undefined);
      }
      await broadcastStatus();
      return result;
    });
  });

  ipcMain.handle('launcher:mods:list', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const request = await resourceLocation(validateLauncherModListRequest(payload));
    const [mods, managed] = await Promise.all([
      listInstanceMods(request),
      fullLauncher.content.installed(request.gameDirectory).catch(() => [])
    ]);
    const managedByFile = new Map<string, { provider: 'modrinth' | 'curseforge'; projectId: string }>();
    for (const entry of managed) {
      if (entry.kind !== 'mod') continue;
      for (const f of entry.files) {
        const base = path.basename(f.path).replace(/\.disabled$/i, '').toLowerCase();
        managedByFile.set(base, { provider: entry.provider, projectId: entry.projectId });
      }
    }
    const localized = await fullLauncher.provider.localizeInstalledContent(
      mods.map((mod) => {
        const cleanFile = mod.fileName.replace(/\.disabled$/i, '').toLowerCase();
        const ref = managedByFile.get(cleanFile);
        const modIds = (mod.metadata?.mods ?? []).map((m) => m.modId).filter((id): id is string => Boolean(id));
        const primary = mod.metadata?.mods?.[0];
        return {
          key: mod.fileName,
          kind: 'mod' as const,
          fileName: mod.fileName,
          modIds,
          displayName: primary?.displayName?.trim() || mod.guessedName,
          guessedName: mod.guessedName,
          ...(ref ? { provider: ref.provider, projectId: ref.projectId } : {})
        };
      })
    ).catch(() => new Map<string, { chineseTitle?: string; chineseDescription?: string; mcmodUrl?: string }>());
    const enrichedMods = mods.map((mod) => {
      const zh = localized.get(mod.fileName);
      return zh ? { ...mod, ...zh } : mod;
    });
    return { mods: enrichedMods, duplicates: detectDuplicateMods(mods) };
  });

  ipcMain.handle('launcher:mods:toggle', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return resource(async () => {
      const request = await resourceLocation(validateLauncherModToggleRequest(payload));
      const result = await setModEnabled(request);
      await broadcastStatus();
      return result;
    });
  });

  ipcMain.handle('launcher:mods:trash', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return resource(async () => {
      const request = await resourceLocation(validateLauncherModTrashRequest(payload));
      const result = await trashInstanceMod(request);
      await broadcastStatus();
      return result;
    });
  });

  ipcMain.handle('launcher:mods:restore', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return resource(async () => {
      const request = await resourceLocation(validateLauncherModRestoreRequest(payload));
      const result = await restoreInstanceMod(request);
      await broadcastStatus();
      return result;
    });
  });

  ipcMain.handle('launcher:mods:trashList', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const request = await resourceLocation(validateLauncherModListRequest(payload));
    return listTrashedInstanceMods(request);
  });

  ipcMain.handle('launcher:mods:checkUpdates', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const request = validateLauncherModListRequest(payload);
    const location = await fullLauncher.resolveInstanceGameDirectory(request);
    return checkInstanceModUpdates({
      provider: fullLauncher.provider,
      minecraftRoot: request.minecraftRoot,
      versionId: request.versionId,
      gameDirectory: location.gameDir,
      minecraftVersion: location.minecraftVersion,
      loader: location.loader
    });
  });

  ipcMain.handle('launcher:probeLaunchPaths', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const request = validateLauncherProbePathsRequest(payload);
    const probePath = async (target: string): Promise<'unset' | 'missing' | 'file' | 'directory'> => {
      if (!target) return 'unset';
      try {
        const info = await stat(target);
        return info.isDirectory() ? 'directory' : 'file';
      } catch {
        return 'missing';
      }
    };
    const rootStatus = await probePath(request.minecraftRoot);
    const javaPathStatus = await probePath(request.javaPath);
    let java: { status: 'unset' | 'missing' | 'ok' | 'unreadable'; version?: string; major?: number } = {
      status: javaPathStatus === 'unset' ? 'unset' : javaPathStatus === 'directory' || javaPathStatus === 'missing' ? 'missing' : 'unreadable'
    };
    if (javaPathStatus === 'file' && path.isAbsolute(request.javaPath)) {
      try {
        const info = await probeJavaVersion(request.javaPath);
        java = { status: 'ok', version: info.version, major: info.major };
      } catch {
        java = { status: 'unreadable' };
      }
    }
    return { root: { status: rootStatus }, java: { pathStatus: javaPathStatus, ...java } };
  });

  ipcMain.handle('launcher:instances:exportMrpack', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return resource(async () => {
      const raw = typeof payload === 'object' && payload ? (payload as Record<string, unknown>) : {};
      const request = validateLauncherInstanceExportRequest(payload);
      const location = await fullLauncher.resolveInstanceGameDirectory(request);
      return exportInstanceAsMrpack({
        minecraftRoot: request.minecraftRoot,
        versionId: request.versionId,
        gameDirectory: location.gameDir,
        outputPath: request.outputPath,
        name: request.name,
        version: request.version,
        provider: fullLauncher.provider,
        bundleAllOverrides: raw.bundleAllOverrides === true,
        includeOptions: raw.includeOptions === true
      });
    });
  });

  ipcMain.handle('launcher:resourcePacks:list', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const request = await resourceLocation(validateLauncherModListRequest(payload));
    const [packs, managed] = await Promise.all([
      listResourcePacks(request),
      fullLauncher.content.installed(request.gameDirectory).catch(() => [])
    ]);
    const managedByFile = new Map<string, { provider: 'modrinth' | 'curseforge'; projectId: string }>();
    for (const entry of managed) {
      if (entry.kind !== 'resourcepack') continue;
      for (const f of entry.files) {
        managedByFile.set(path.basename(f.path).toLowerCase(), { provider: entry.provider, projectId: entry.projectId });
      }
    }
    const localized = await fullLauncher.provider.localizeInstalledContent(
      packs.map((pack) => {
        const ref = managedByFile.get(pack.fileName.toLowerCase());
        return {
          key: pack.fileName,
          kind: 'resourcepack' as const,
          fileName: pack.fileName,
          displayName: pack.fileName.replace(/\.zip$/i, ''),
          ...(ref ? { provider: ref.provider, projectId: ref.projectId } : {})
        };
      })
    ).catch(() => new Map<string, { chineseTitle?: string; chineseDescription?: string; mcmodUrl?: string }>());
    return packs.map((pack) => {
      const zh = localized.get(pack.fileName);
      return zh ? { ...pack, ...zh } : pack;
    });
  });

  ipcMain.handle('launcher:resourcePacks:toggle', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return resource(async () => {
      const request = await resourceLocation(validateLauncherPackToggleRequest(payload));
      const result = await setResourcePackEnabled({
        minecraftRoot: request.minecraftRoot,
        versionId: request.versionId,
        gameDirectory: request.gameDirectory,
        packFileName: request.fileName,
        enabled: request.enabled,
        backupDir: desktopPaths.resourcePackBackupsDir
      });
      await broadcastStatus();
      return result;
    });
  });

  ipcMain.handle('launcher:resourcePacks:backup', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return resource(async () => {
      const raw = typeof payload === 'object' && payload ? (payload as Record<string, unknown>) : {};
      const request = await resourceLocation(validateLauncherPackToggleRequest({ ...raw, enabled: true }));
      const result = await backupResourcePack({
        minecraftRoot: request.minecraftRoot,
        versionId: request.versionId,
        gameDirectory: request.gameDirectory,
        packFileName: request.fileName,
        backupDir: desktopPaths.resourcePackBackupsDir
      });
      await broadcastStatus();
      return result;
    });
  });

  ipcMain.handle('launcher:shaderPacks:list', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const request = await resourceLocation(validateLauncherModListRequest(payload));
    const [packs, managed] = await Promise.all([
      listShaderPacks(request),
      fullLauncher.content.installed(request.gameDirectory).catch(() => [])
    ]);
    const managedByFile = new Map<string, { provider: 'modrinth' | 'curseforge'; projectId: string }>();
    for (const entry of managed) {
      if (entry.kind !== 'shader') continue;
      for (const f of entry.files) {
        managedByFile.set(path.basename(f.path).toLowerCase(), { provider: entry.provider, projectId: entry.projectId });
      }
    }
    const localized = await fullLauncher.provider.localizeInstalledContent(
      packs.map((pack) => {
        const ref = managedByFile.get(pack.fileName.toLowerCase());
        return {
          key: pack.fileName,
          kind: 'shader' as const,
          fileName: pack.fileName,
          displayName: pack.fileName.replace(/\.zip$/i, ''),
          ...(ref ? { provider: ref.provider, projectId: ref.projectId } : {})
        };
      })
    ).catch(() => new Map<string, { chineseTitle?: string; chineseDescription?: string; mcmodUrl?: string }>());
    return packs.map((pack) => {
      const zh = localized.get(pack.fileName);
      return zh ? { ...pack, ...zh } : pack;
    });
  });

  ipcMain.handle('launcher:shaderPacks:toggle', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return resource(async () => {
      const request = await resourceLocation(validateLauncherPackToggleRequest(payload));
      const result = await setShaderPackEnabled({
        minecraftRoot: request.minecraftRoot,
        versionId: request.versionId,
        gameDirectory: request.gameDirectory,
        shaderFileName: request.fileName,
        enabled: request.enabled,
        backupDir: desktopPaths.shaderPackBackupsDir
      });
      await broadcastStatus();
      return result;
    });
  });

  ipcMain.handle('launcher:shaderPacks:backup', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return resource(async () => {
      const raw = typeof payload === 'object' && payload ? (payload as Record<string, unknown>) : {};
      const request = await resourceLocation(validateLauncherPackToggleRequest({ ...raw, enabled: true }));
      const result = await backupShaderPack({
        minecraftRoot: request.minecraftRoot,
        versionId: request.versionId,
        gameDirectory: request.gameDirectory,
        shaderFileName: request.fileName,
        backupDir: desktopPaths.shaderPackBackupsDir
      });
      await broadcastStatus();
      return result;
    });
  });

  ipcMain.handle('launcher:configs:list', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const request = await resourceLocation(validateLauncherModListRequest(payload));
    return listConfigFiles(request);
  });

  ipcMain.handle('launcher:configs:preview', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const request = await resourceLocation(validateLauncherConfigFileRequest(payload));
    return previewConfigFile(request);
  });

  ipcMain.handle('launcher:configs:backup', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return resource(async () => {
      const request = await resourceLocation(validateLauncherConfigFileRequest(payload));
      const result = await backupConfigFile({
        ...request,
        backupDir: desktopPaths.configBackupsDir
      });
      await broadcastStatus();
      return result;
    });
  });

  ipcMain.handle('launcher:saves:list', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const request = await resourceLocation(validateLauncherModListRequest(payload));
    return listSaves(request);
  });

  ipcMain.handle('launcher:saves:copy', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return resource(async () => {
      const request = await resourceLocation(validateLauncherSaveCopyRequest(payload));
      const result = await copySave(request);
      await broadcastStatus();
      return result;
    });
  });

  ipcMain.handle('launcher:saves:trash', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return resource(async () => {
      const request = await resourceLocation(validateLauncherSaveDeleteRequest(payload));
      const result = await moveSaveToTrash(request);
      await broadcastStatus();
      return result;
    });
  });

  ipcMain.handle('launcher:saves:backup', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return resource(async () => {
      const request = await resourceLocation(validateLauncherSaveBackupRequest(payload));
      const result = await createSaveBackup({
        ...request,
        backupDir: desktopPaths.saveBackupsDir
      });
      await broadcastStatus();
      return result;
    });
  });

  ipcMain.handle('launcher:saves:restore', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return resource(async () => {
      const request = await resourceLocation(validateLauncherSaveRestoreRequest(payload));
      const result = await restoreSaveBackup(request);
      await broadcastStatus();
      return result;
    });
  });

  const startupInstanceSelection = createStartupInstanceSelection(process.argv);
  ipcMain.handle('launcher:instances:shortcut:support', async (event) => {
    requireTrustedMainWindowFrame(event);
    return { supported: process.platform === 'win32' };
  });

  ipcMain.handle('launcher:instances:shortcut:create', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const request = validateInstanceShortcutRequest(payload);
    if (process.platform !== 'win32') return { ok: false as const, reason: 'unsupported' as const };
    try {
      const plan = planInstanceShortcut({
        platform: process.platform,
        desktopDir: app.getPath('desktop'),
        execPath: app.getPath('exe'),
        isPackaged: app.isPackaged,
        appPath: app.getAppPath(),
        instanceId: request.instanceId,
        displayName: request.displayName,
        exists: (candidatePath) => fsSync.existsSync(candidatePath)
      });
      if (!shell.writeShortcutLink(plan.shortcutPath, 'create', plan.options)) {
        return { ok: false as const, reason: 'write_failed' as const };
      }
      return { ok: true as const, shortcutPath: plan.shortcutPath };
    } catch (error) {
      if (error instanceof InstanceShortcutError && error.code === 'instance_shortcut_name_conflict') {
        return { ok: false as const, reason: 'name_conflict' as const };
      }
      return { ok: false as const, reason: 'write_failed' as const };
    }
  });

  ipcMain.handle('launcher:instances:startupSelection', async (event) => {
    requireTrustedMainWindowFrame(event);
    return { instanceId: startupInstanceSelection.take() ?? null };
  });

  ipcMain.handle('launcher:instances:importLocalFiles', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return resource(async () => {
      const raw = typeof payload === 'object' && payload ? (payload as Record<string, unknown>) : {};
      const base = validateLauncherModListRequest({
        minecraftRoot: raw.minecraftRoot,
        versionId: raw.versionId
      });
      const kind = raw.kind === 'mods' || raw.kind === 'resourcepacks' || raw.kind === 'shaderpacks'
        ? raw.kind
        : null;
      if (!kind) throw new Error('不支持的本地导入目标类型');
      const filePaths = Array.isArray(raw.filePaths)
        ? raw.filePaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).slice(0, 64)
        : [];
      if (filePaths.length === 0) return { imported: [], skipped: [] };
      const location = await fullLauncher.resolveInstanceGameDirectory(base);
      const targetDir = path.join(location.gameDir, kind);
      await mkdir(targetDir, { recursive: true });
      const allowedExt = kind === 'mods' ? ['.jar'] : ['.zip'];
      const imported: string[] = [];
      const skipped: Array<{ fileName: string; reason: string }> = [];
      for (const sourcePath of filePaths) {
        const cleanPath = path.resolve(sourcePath);
        const fileName = path.basename(cleanPath);
        const ext = path.extname(fileName).toLowerCase();
        if (!fileName || fileName.includes('\0') || !allowedExt.includes(ext)) {
          skipped.push({ fileName: fileName || sourcePath, reason: `仅支持 ${allowedExt.join('/')} 文件` });
          continue;
        }
        try {
          const info = await stat(cleanPath);
          if (!info.isFile()) {
            skipped.push({ fileName, reason: '不是普通文件' });
            continue;
          }
        } catch {
          skipped.push({ fileName, reason: '文件不存在或无法读取' });
          continue;
        }
        const destPath = path.join(targetDir, fileName);
        if (fsSync.existsSync(destPath)) {
          skipped.push({ fileName, reason: '目标目录已存在同名文件' });
          continue;
        }
        await copyFile(cleanPath, destPath);
        imported.push(fileName);
      }
      if (imported.length > 0) await broadcastStatus();
      return { imported, skipped };
    });
  });
}
