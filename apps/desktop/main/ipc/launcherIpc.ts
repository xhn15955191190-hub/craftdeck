import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ipcMain, shell } from 'electron';
import { redactSensitiveText } from '../../../../src/desktop/appConfig.js';
import {
  validateLauncherCrashReportRequest,
  validateLauncherJavaPathRequest,
  validateLauncherLogSearchRequest,
  validateLauncherManagedPathRequest,
  validateLauncherModListRequest,
  validateLauncherRuntimeCheckRequest
} from '../../../../src/desktop/ipcValidation.js';
import { analyzeCrashLocally, type DiagnosticKind } from '../../../../src/launcher/crashAnalyzer.js';
import { exportGameDiagnosticPackage } from '../../../../src/launcher/gameDiagnostics.js';
import { readInstanceMetadataStore, validateInstanceVersionId } from '../../../../src/launcher/instanceMetadata.js';
import { mergeInstanceLaunchSettings } from '../../../../src/launcher/instanceManager.js';
import { discoverJavaRuntimes, readJavaVersion, type JavaRuntimeInfo } from '../../../../src/launcher/javaRuntimeManager.js';
import { installTemurinWindowsJre } from '../../../../src/launcher/installation/temurinRuntimeInstall.js';
import type { LauncherSettings } from '../../../../src/launcher/launcherSchemas.js';
import { readLauncherSettings, saveLauncherSettings, validateJavaPath } from '../../../../src/launcher/launcherSettings.js';
import {
  listCrashReports,
  readCrashReport,
  readGameLogFile,
  searchGameLogs,
  tailLatestLog
} from '../../../../src/launcher/logManager.js';
import { inspectVersionDirectory, scanInstalledMinecraftVersions } from '../../../../src/launcher/minecraftScanner.js';
import { listInstanceMods } from '../../../../src/launcher/modManager.js';
import { runPreLaunchHealthCheck } from '../../../../src/launcher/preLaunchHealthCheck.js';
import {
  analyzeJvmArgs,
  getJavaRecommendation,
  pickBestJavaRuntime,
  suggestMemorySettings
} from '../../../../src/launcher/runtimeAdvisor.js';
import { autoBackupLatestSaveOnLaunch } from '../../../../src/launcher/saveManager.js';
import { disposeMultiplayerSession } from './multiplayerIpc.js';
import type { MainIpcContext } from '../main.js';

export function registerLauncherIpc(ctx: MainIpcContext): void {
  const {
    applyProxySettings,
    broadcastStatus,
    buildRuntimeDiagnostics,
    countInstanceMods,
    defaultMinecraftRoot,
    desktopPaths,
    fullLauncher,
    launcherInstancesPath,
    launcherSettingsPath,
    minecraftLauncher,
    readJavaVersionIfAvailable,
    readLatestCrashReportText,
    requireTrustedMainWindowFrame
  } = ctx;

  const readHydratedSettings = async (): Promise<LauncherSettings> => {
    const settings = await readLauncherSettings(launcherSettingsPath);
    if (settings.minecraftRoot.trim()) return settings;
    await fs.mkdir(defaultMinecraftRoot, { recursive: true }).catch(() => undefined);
    return { ...settings, minecraftRoot: defaultMinecraftRoot };
  };

  const resolveEffectiveJavaPath = async (
    minecraftRoot: string,
    minecraftVersion: string,
    configuredJavaPath: string,
    managedJavaPath?: string,
    requiredJavaMajor?: number
  ): Promise<string> => {
    if (configuredJavaPath.trim()) return configuredJavaPath;
    if (managedJavaPath?.trim()) return managedJavaPath;
    const discovered = await discoverJavaRuntimes({ minecraftRoot }).catch(() => []);
    return pickBestJavaRuntime(minecraftVersion, discovered, requiredJavaMajor)?.path ?? '';
  };

  const resolveGameDirectory = async (minecraftRoot: string, versionId?: string): Promise<string | undefined> => {
    if (!minecraftRoot || !versionId) return undefined;
    try {
      return (await fullLauncher.resolveInstanceGameDirectory({ minecraftRoot, versionId })).gameDir;
    } catch {
      return (await fullLauncher.knownGameDirectories(minecraftRoot))[versionId];
    }
  };

  ipcMain.handle('launcher:settings:read', async (event) => {
    requireTrustedMainWindowFrame(event);
    return readHydratedSettings();
  });

  ipcMain.handle('launcher:settings:save', async (event, payload: LauncherSettings) => {
    requireTrustedMainWindowFrame(event);
    const saved = await fullLauncher.withAccountMutation(() => saveLauncherSettings(payload, launcherSettingsPath));
    await applyProxySettings(saved.httpProxyUrl).catch(() => undefined);
    if (!saved.enableMultiplayer) {
      await disposeMultiplayerSession();
    }
    await broadcastStatus();
    return saved;
  });

  const JAVA_CACHE_TTL_MS = 5 * 60 * 1000;
  let javaScanCache: { key: string; at: number; runtimes: JavaRuntimeInfo[] } | null = null;
  let javaInstallInFlight: Promise<{ major: number; javaPath: string; releaseName: string }> | null = null;

  ipcMain.handle('launcher:runtime:java:scan', async (event, payload?: { forceRefresh?: boolean }) => {
    requireTrustedMainWindowFrame(event);
    const settings = await readHydratedSettings();
    const cacheKey = `${settings.minecraftRoot.toLowerCase()}|${settings.javaPath.toLowerCase()}`;
    if (
      !payload?.forceRefresh
      && javaScanCache
      && javaScanCache.key === cacheKey
      && Date.now() - javaScanCache.at < JAVA_CACHE_TTL_MS
    ) {
      return javaScanCache.runtimes;
    }
    const runtimes = await discoverJavaRuntimes({ configuredJavaPath: settings.javaPath, minecraftRoot: settings.minecraftRoot });
    javaScanCache = { key: cacheKey, at: Date.now(), runtimes };
    return runtimes;
  });

  ipcMain.handle('launcher:runtime:java:install', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const major = Number(raw.major);
    if (major !== 8 && major !== 17 && major !== 21) {
      throw new Error('目前仅支持一键下载 Java 8、Java 17 或 Java 21');
    }
    if (minecraftLauncher.getSnapshot().status === 'running') {
      throw new Error('游戏正在运行，请先关闭 Minecraft 再安装或重装 Java');
    }
    if (javaInstallInFlight) {
      throw new Error('已有 Java 下载任务正在进行中，请稍候');
    }
    const settings = await readHydratedSettings();
    const minecraftRoot = settings.minecraftRoot;
    const destinationRoot = path.join(minecraftRoot, 'runtime');
    const task = fullLauncher.withResourceMutation(async () => {
      const installed = await installTemurinWindowsJre({
        major,
        destinationRoot,
        minecraftRoot,
        allowThirdPartyProxies: settings.allowTemurinGithubProxies === true
      });
      javaScanCache = null;
      return {
        major,
        javaPath: installed.javaPath,
        releaseName: installed.asset.releaseName
      };
    });
    javaInstallInFlight = task;
    try {
      return await task;
    } finally {
      if (javaInstallInFlight === task) javaInstallInFlight = null;
    }
  });

  ipcMain.handle('launcher:runtime:java:version', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const request = validateLauncherJavaPathRequest(payload);
    return readJavaVersion(request.javaPath);
  });

  ipcMain.handle('launcher:runtime:advice', async (event, payload?: { minecraftRoot?: string; javaPath?: string; versionId?: string }) => {
    requireTrustedMainWindowFrame(event);
    const settings = await readHydratedSettings();
    const request = validateLauncherRuntimeCheckRequest({
      minecraftRoot: payload?.minecraftRoot || settings.minecraftRoot,
      javaPath: '',
      versionId: payload?.versionId || settings.selectedVersionId
    });
    const metadataStore = await readInstanceMetadataStore(launcherInstancesPath);
    const metadata = metadataStore.instances[request.versionId];
    const baseRuntimeSettings = mergeInstanceLaunchSettings(
      { ...settings, minecraftRoot: request.minecraftRoot, selectedVersionId: request.versionId },
      metadata
    );
    const rawExplicitJava = payload?.javaPath && payload.javaPath !== settings.javaPath ? payload.javaPath.trim() : '';
    const explicitCandidateJava = rawExplicitJava ? validateJavaPath(rawExplicitJava) : '';
    const managedJavaPath = await fullLauncher.readInstanceManagedJavaPath(request.minecraftRoot, request.versionId);
    // Match startGame precedence: customJavaPath > explicit payload > managed record.javaPath > global settings.javaPath > auto-discover
    const preferredJava = metadata?.customJavaPath?.trim()
      || explicitCandidateJava.trim()
      || managedJavaPath
      || baseRuntimeSettings.javaPath;
    const gameDirectory = await resolveGameDirectory(request.minecraftRoot, request.versionId);
    const selectedVersion = await inspectVersionDirectory(request.minecraftRoot, request.versionId, gameDirectory);
    const effectiveJavaPath = await resolveEffectiveJavaPath(
      request.minecraftRoot,
      selectedVersion.minecraftVersion,
      preferredJava,
      managedJavaPath,
      selectedVersion.requiredJavaMajor
    );
    const runtimeSettings = { ...baseRuntimeSettings, javaPath: effectiveJavaPath };
    const javaVersion = await readJavaVersionIfAvailable(runtimeSettings.javaPath);
    const modCount = await countInstanceMods(request.minecraftRoot, request.versionId, selectedVersion.hasMods);
    return {
      selectedVersion,
      javaVersion,
      javaRecommendation: getJavaRecommendation(selectedVersion.minecraftVersion, javaVersion, selectedVersion.requiredJavaMajor),
      memorySuggestion: suggestMemorySettings({
        isModpack: selectedVersion.isModpack,
        modCount
      }),
      jvmAnalysis: analyzeJvmArgs({
        minMemoryMb: runtimeSettings.minMemoryMb,
        maxMemoryMb: runtimeSettings.maxMemoryMb,
        extraJvmArgs: runtimeSettings.extraJvmArgs
      })
    };
  });

  ipcMain.handle('launcher:runtime:health', async (event, payload?: { minecraftRoot?: string; javaPath?: string; versionId?: string }) => {
    requireTrustedMainWindowFrame(event);
    const settings = await readHydratedSettings();
    const request = validateLauncherRuntimeCheckRequest({
      minecraftRoot: payload?.minecraftRoot || settings.minecraftRoot,
      javaPath: '',
      versionId: payload?.versionId || settings.selectedVersionId
    });
    const metadataStore = await readInstanceMetadataStore(launcherInstancesPath);
    const metadata = metadataStore.instances[request.versionId];
    const baseRuntimeSettings = mergeInstanceLaunchSettings(
      { ...settings, minecraftRoot: request.minecraftRoot, selectedVersionId: request.versionId },
      metadata
    );
    const rawExplicitJava = payload?.javaPath && payload.javaPath !== settings.javaPath ? payload.javaPath.trim() : '';
    const explicitCandidateJava = rawExplicitJava ? validateJavaPath(rawExplicitJava) : '';
    const managedJavaPath = await fullLauncher.readInstanceManagedJavaPath(request.minecraftRoot, request.versionId);
    const preferredJava = metadata?.customJavaPath?.trim()
      || explicitCandidateJava.trim()
      || managedJavaPath
      || baseRuntimeSettings.javaPath;
    const gameDirectory = await resolveGameDirectory(request.minecraftRoot, request.versionId);
    const selectedVersion = await inspectVersionDirectory(request.minecraftRoot, request.versionId, gameDirectory);
    const effectiveJavaPath = await resolveEffectiveJavaPath(
      request.minecraftRoot,
      selectedVersion.minecraftVersion,
      preferredJava,
      managedJavaPath,
      selectedVersion.requiredJavaMajor
    );
    const runtimeSettings = { ...baseRuntimeSettings, javaPath: effectiveJavaPath };
    const javaVersion = await readJavaVersionIfAvailable(runtimeSettings.javaPath);
    return runPreLaunchHealthCheck({
      settings: runtimeSettings,
      dataDir: desktopPaths.dataDir,
      logsDir: desktopPaths.logsDir,
      selectedVersion,
      javaVersion
    });
  });

  ipcMain.handle('launcher:scanVersions', async (event) => {
    requireTrustedMainWindowFrame(event);
    const settings = await readHydratedSettings();
    const minecraftRoot = settings.minecraftRoot || defaultMinecraftRoot;
    const gameDirectories = await fullLauncher.knownGameDirectories(minecraftRoot);
    return scanInstalledMinecraftVersions({ minecraftRoot, gameDirectories });
  });

  ipcMain.handle('launcher:start', async (event, payload?: { minecraftRoot?: string; javaPath?: string; versionId?: string; serverHost?: string; serverPort?: number; worldName?: string }) => {
    requireTrustedMainWindowFrame(event);
    try {
      const settings = await readHydratedSettings();
      const targetRoot = payload?.minecraftRoot || settings.minecraftRoot;
      const targetVersionId = payload?.versionId || settings.selectedVersionId;
      if (targetRoot && targetVersionId) {
        const metaStore = await readInstanceMetadataStore(launcherInstancesPath);
        if (metaStore.instances[targetVersionId]?.autoBackupSaveOnLaunch) {
          const gameDirectory = await resolveGameDirectory(targetRoot, targetVersionId);
          await autoBackupLatestSaveOnLaunch({
            minecraftRoot: targetRoot,
            versionId: targetVersionId,
            gameDirectory,
            backupDir: desktopPaths.saveBackupsDir,
            maxKeep: 5
          });
        }
      }
    } catch {
      /* Pre-launch auto save backup is best-effort and must never block launching */
    }
    const result = await fullLauncher.startGame(payload);
    await broadcastStatus();
    if (result.started) {
      const settings = await readHydratedSettings().catch(() => undefined);
      ctx.applyAfterLaunchAction(settings?.afterLaunchAction ?? 'keep');
    }
    return result;
  });

  ipcMain.handle('launcher:stop', async (event) => {
    requireTrustedMainWindowFrame(event);
    const result = minecraftLauncher.stop();
    await broadcastStatus();
    return result;
  });

  ipcMain.handle('launcher:status', (event) => {
    requireTrustedMainWindowFrame(event);
    return minecraftLauncher.getSnapshot();
  });

  const SAFE_OPEN_FILE_EXTS = new Set(['.log', '.txt']);
  const openSafeManagedTarget = async (allowedRoot: string, rawTarget: string): Promise<string> => {
    if (!rawTarget || rawTarget.includes('\0') || /^(\\\\|\/\/)/.test(rawTarget)) {
      throw new Error('目标路径无效');
    }
    const request = validateLauncherManagedPathRequest({ minecraftRoot: allowedRoot, targetPath: rawTarget });
    const lstat = await fs.lstat(request.targetPath);
    if (lstat.isSymbolicLink()) {
      throw new Error('拒绝打开符号链接路径');
    }
    const realRoot = await fs.realpath(request.minecraftRoot);
    const realTarget = await fs.realpath(request.targetPath);
    const normRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
    const normTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
    if (normTarget !== normRoot && !normTarget.startsWith(`${normRoot}${path.sep}`)) {
      throw new Error('目标路径超出受管目录范围');
    }
    if (!lstat.isDirectory()) {
      const ext = path.extname(realTarget).toLowerCase();
      if (!SAFE_OPEN_FILE_EXTS.has(ext)) {
        throw new Error('仅允许打开目录或纯文本/日志文件');
      }
    }
    return shell.openPath(realTarget);
  };

  ipcMain.handle('launcher:openPath', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const settings = await readHydratedSettings();
    const allowedRoot = settings.minecraftRoot || defaultMinecraftRoot;
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const targetPath = typeof raw.targetPath === 'string' ? raw.targetPath : '';
    return openSafeManagedTarget(allowedRoot, targetPath);
  });

  ipcMain.handle('launcher:openLatestLog', async (event, payload?: { minecraftRoot?: string; versionPath?: string; versionId?: string }) => {
    requireTrustedMainWindowFrame(event);
    const settings = await readHydratedSettings();
    const minecraftRoot = settings.minecraftRoot || defaultMinecraftRoot;
    const gameDirectory = await resolveGameDirectory(minecraftRoot, payload?.versionId);
    if (gameDirectory) {
      return openSafeManagedTarget(gameDirectory, path.join(gameDirectory, 'logs', 'latest.log'));
    }
    const latest = payload?.versionPath
      ? path.join(payload.versionPath, 'logs', 'latest.log')
      : path.join(minecraftRoot, 'logs', 'latest.log');
    return openSafeManagedTarget(minecraftRoot, latest);
  });

  ipcMain.handle('launcher:openCrashReports', async (event, payload?: { minecraftRoot?: string; versionPath?: string; versionId?: string }) => {
    requireTrustedMainWindowFrame(event);
    const settings = await readHydratedSettings();
    const minecraftRoot = settings.minecraftRoot || defaultMinecraftRoot;
    const gameDirectory = await resolveGameDirectory(minecraftRoot, payload?.versionId);
    if (gameDirectory) {
      return openSafeManagedTarget(gameDirectory, path.join(gameDirectory, 'crash-reports'));
    }
    const targetPath = payload?.versionPath
      ? path.join(payload.versionPath, 'crash-reports')
      : path.join(minecraftRoot, 'crash-reports');
    return openSafeManagedTarget(minecraftRoot, targetPath);
  });

  ipcMain.handle('launcher:openInstanceContentDir', async (event, payload?: { minecraftRoot?: string; versionId?: string; kind?: string }) => {
    requireTrustedMainWindowFrame(event);
    const settings = await readLauncherSettings(launcherSettingsPath);
    const minecraftRoot = payload?.minecraftRoot || settings.minecraftRoot;
    const kinds = ['mods', 'config', 'kubejs', 'resourcepacks', 'shaderpacks', 'datapacks', 'saves', 'logs', 'crash-reports'] as const;
    const kind = kinds.find((candidate) => candidate === payload?.kind);
    if (!kind) return '实例或目录参数无效。';
    let versionId: string;
    try { versionId = validateInstanceVersionId(payload?.versionId ?? ''); } catch { return '实例或目录参数无效。'; }
    const gameDirectory = await resolveGameDirectory(minecraftRoot, versionId);
    const base = gameDirectory ?? path.join(minecraftRoot, 'versions', versionId);
    const target = path.join(base, kind);
    const stat = await fs.stat(target).catch(() => undefined);
    if (!stat?.isDirectory()) return '该目录尚不存在。';
    return shell.openPath(target);
  });

  ipcMain.handle('launcher:openInstanceGameDirectory', async (event, payload?: { minecraftRoot?: string; versionId?: string }) => {
    requireTrustedMainWindowFrame(event);
    const settings = await readLauncherSettings(launcherSettingsPath);
    const minecraftRoot = payload?.minecraftRoot || settings.minecraftRoot;
    let versionId: string;
    try { versionId = validateInstanceVersionId(payload?.versionId ?? ''); } catch { return '实例或目录参数无效。'; }
    const location = await fullLauncher.resolveInstanceGameDirectory({ minecraftRoot, versionId });
    const target = location.gameDir;
    const stat = await fs.stat(target).catch(() => undefined);
    if (!stat?.isDirectory()) return '该目录尚不存在。';
    return shell.openPath(target);
  });

  const withGameDirectory = async <T extends { minecraftRoot: string; versionId: string }>(
    request: T
  ): Promise<T & { gameDirectory?: string }> => ({
    ...request,
    gameDirectory: await resolveGameDirectory(request.minecraftRoot, request.versionId)
  });

  ipcMain.handle('launcher:logs:tailLatest', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const request = validateLauncherModListRequest(payload);
    return tailLatestLog({ ...(await withGameDirectory(request)), lines: 500 });
  });

  ipcMain.handle('launcher:logs:search', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const request = validateLauncherLogSearchRequest(payload);
    return searchGameLogs(await withGameDirectory(request));
  });

  ipcMain.handle('launcher:crashReports:list', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const request = validateLauncherModListRequest(payload);
    return listCrashReports(await withGameDirectory(request));
  });

  ipcMain.handle('launcher:crashReports:read', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const request = validateLauncherCrashReportRequest(payload);
    return readCrashReport(await withGameDirectory(request));
  });

  ipcMain.handle('launcher:diagnostics:analyze', async (event, payload: { minecraftRoot?: string; versionId?: string; kind?: DiagnosticKind; fileName?: string }) => {
    requireTrustedMainWindowFrame(event);
    const settings = await readLauncherSettings(launcherSettingsPath);
    const request = validateLauncherModListRequest({
      minecraftRoot: payload?.minecraftRoot || settings.minecraftRoot,
      versionId: payload?.versionId || settings.selectedVersionId
    });
    const rawKind = payload?.kind;
    const kind: DiagnosticKind =
      rawKind === 'crash-report' || rawKind === 'launch-failure' || rawKind === 'mod-conflict' || rawKind === 'latest-log'
        ? rawKind
        : 'latest-log';
    const gameDirectory = await resolveGameDirectory(request.minecraftRoot, request.versionId);
    const latestLog = await readGameLogFile({ ...request, gameDirectory, logName: 'latest.log', maxChars: 80_000 });
    const crashReport = payload?.fileName
      ? (await readCrashReport({ ...request, gameDirectory, fileName: payload.fileName, maxChars: 80_000 })).content
      : await readLatestCrashReportText(request.minecraftRoot, request.versionId, gameDirectory);
    const mods = await listInstanceMods({ ...request, gameDirectory });
    return analyzeCrashLocally({
      kind,
      latestLog,
      crashReport,
      launcherError: minecraftLauncher.getSnapshot().lastError,
      modFiles: mods.map((mod) => mod.fileName)
    });
  });

  ipcMain.handle('launcher:diagnostics:exportGame', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const request = validateLauncherModListRequest(payload);
    const settings = await readLauncherSettings(launcherSettingsPath);
    const metadataStore = await readInstanceMetadataStore(launcherInstancesPath);
    const runtimeDiagnostics = await buildRuntimeDiagnostics({
      settings: { ...settings, minecraftRoot: request.minecraftRoot, selectedVersionId: request.versionId },
      request
    });
    const result = await exportGameDiagnosticPackage({
      ...request,
      gameDirectory: await resolveGameDirectory(request.minecraftRoot, request.versionId),
      outputDir: desktopPaths.diagnosticsDir,
      launcherSettings: settings,
      instanceMetadata: metadataStore.instances[request.versionId],
      launcherSnapshot: minecraftLauncher.getSnapshot(),
      runtimeDiagnostics
    });
    await broadcastStatus();
    return result;
  });

  ipcMain.handle('renderer:crash', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    try {
      const record = (payload ?? {}) as { name?: unknown; stack?: unknown; componentStack?: unknown; at?: unknown };
      const home = os.homedir();
      const scrub = (s: string): string => {
        let out = redactSensitiveText(s);
        if (home && home.length >= 3) {
          out = out.replace(new RegExp(home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '<HOME>');
        }
        return out;
      };
      const clean = {
        name: typeof record.name === 'string' ? scrub(record.name.slice(0, 200)) : 'Error',
        stack: typeof record.stack === 'string' ? scrub(record.stack.slice(0, 4_000)) : undefined,
        componentStack: typeof record.componentStack === 'string' ? scrub(record.componentStack.slice(0, 4_000)) : undefined,
        at: typeof record.at === 'string' ? record.at.slice(0, 64) : new Date().toISOString()
      };
      await fs.mkdir(desktopPaths.logsDir, { recursive: true });
      const logPath = path.join(desktopPaths.logsDir, 'renderer-crashes.jsonl');
      const existingStat = await fs.stat(logPath).catch(() => null);
      if (existingStat && existingStat.size > 512 * 1024) {
        await fs.writeFile(logPath, `${JSON.stringify(clean)}\n`, 'utf8');
      } else {
        await fs.appendFile(logPath, `${JSON.stringify(clean)}\n`, 'utf8');
      }
      return true;
    } catch {
      return false;
    }
  });
}
