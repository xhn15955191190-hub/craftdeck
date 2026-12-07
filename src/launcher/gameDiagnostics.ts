import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { redactSensitiveText } from '../desktop/appConfig.js';
import { writeZipArchive, type ZipArchiveEntry } from '../desktop/backupService.js';
import type { InstanceMetadata } from './instanceMetadata.js';
import { getInstanceGameDirectory, getInstanceVersionPath } from './instanceManager.js';
import type { LauncherSettings, MinecraftLauncherSnapshot } from './launcherSchemas.js';
import type { JavaRuntimeInfo, JavaVersionInfo } from './javaRuntimeManager.js';
import type { PreLaunchHealthCheckResult } from './preLaunchHealthCheck.js';
import { listInstanceMods } from './modManager.js';
import { listCrashReports, readCrashReport, readGameLogFile, truncateMiddle } from './logManager.js';
import { inspectVersionDirectory } from './minecraftScanner.js';

export type GameDiagnosticPackageResult = {
  packagePath: string;
  fileName: string;
  includedFiles: string[];
};

export async function exportGameDiagnosticPackage(options: {
  minecraftRoot: string;
  versionId: string;
  // Instances may keep their runtime files (mods/config/logs) in an
  // independent game directory instead of versions/<id>. Without it every
  // read below lands on the metadata-only version directory and the package
  // comes out empty for exactly the instances that need diagnostics most
  // (R9-3, resume7 acceptance).
  gameDirectory?: string;
  outputDir: string;
  launcherSettings: LauncherSettings;
  instanceMetadata?: InstanceMetadata;
  launcherSnapshot?: MinecraftLauncherSnapshot;
  runtimeDiagnostics?: {
    javaRuntimes?: JavaRuntimeInfo[];
    currentJavaVersion?: JavaVersionInfo;
    preLaunchCheck?: PreLaunchHealthCheckResult;
  };
  now?: () => string;
}): Promise<GameDiagnosticPackageResult> {
  const createdAt = options.now?.() ?? new Date().toISOString();
  const fileName = `game-diagnostic-${formatTimestamp(createdAt)}.zip`;
  const packagePath = path.join(options.outputDir, fileName);
  const versionPath = getInstanceGameDirectory(options.minecraftRoot, options.versionId, options.gameDirectory);
  const entries: ZipArchiveEntry[] = [];
  const includedFiles: string[] = [];
  const homeDir = os.homedir();
  const redactDiagnosticText = (text: string): string => {
    let out = redactSensitiveText(text);
    if (homeDir && homeDir.length >= 3) {
      const escapedFwd = homeDir.replace(/\\/g, '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const escapedBack = homeDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const escapedJson = homeDir.replace(/\\/g, '\\\\').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out
        .replace(new RegExp(escapedJson, 'gi'), '<HOME>')
        .replace(new RegExp(escapedBack, 'gi'), '<HOME>')
        .replace(new RegExp(escapedFwd, 'gi'), '<HOME>');
    }
    return out;
  };
  const addEntry = (name: string, text: string | Buffer): void => {
    const data = Buffer.isBuffer(text) ? text : Buffer.from(redactDiagnosticText(text), 'utf8');
    entries.push({ name, data });
    includedFiles.push(name);
  };

  const latestLog = await readGameLogFile({
    minecraftRoot: options.minecraftRoot,
    versionId: options.versionId,
    gameDirectory: options.gameDirectory,
    logName: 'latest.log',
    maxChars: 80_000
  });
  if (latestLog) addEntry('latest-log-summary.txt', truncateMiddle(latestLog, 80_000));

  const crashReports = await listCrashReports({ minecraftRoot: options.minecraftRoot, versionId: options.versionId, gameDirectory: options.gameDirectory, limit: 1 });
  if (crashReports[0]) {
    const crash = await readCrashReport({
      minecraftRoot: options.minecraftRoot,
      versionId: options.versionId,
      gameDirectory: options.gameDirectory,
      fileName: crashReports[0].fileName,
      maxChars: 80_000
    });
    addEntry('latest-crash-report.txt', crash.content);
  }

  const mods = await listInstanceMods({ minecraftRoot: options.minecraftRoot, versionId: options.versionId, gameDirectory: options.gameDirectory });
  addEntry('mods-list.json', `${JSON.stringify(mods.map((mod) => ({
    fileName: mod.fileName,
    enabled: mod.enabled,
    guessedName: mod.guessedName,
    guessedVersion: mod.guessedVersion,
    sizeBytes: mod.sizeBytes,
    modifiedAt: mod.modifiedAt
  })), null, 2)}\n`);
  addEntry('config-files.txt', (await listRelativeFiles(path.join(versionPath, 'config'))).join('\n'));

  const version = await inspectVersionDirectory(options.minecraftRoot, options.versionId).catch(() => undefined);
  addEntry('environment.json', `${JSON.stringify({
    versionId: options.versionId,
    versionPath,
    minecraftVersion: version?.minecraftVersion ?? '',
    loaderType: version?.loaderType ?? 'unknown',
    javaPath: options.launcherSettings.javaPath,
    minMemoryMb: options.launcherSettings.minMemoryMb,
    maxMemoryMb: options.launcherSettings.maxMemoryMb,
    gameWindowWidth: options.launcherSettings.gameWindowWidth,
    gameWindowHeight: options.launcherSettings.gameWindowHeight,
    extraJvmArgs: redactSensitiveText(options.launcherSettings.extraJvmArgs),
    launcherStatus: options.launcherSnapshot?.status ?? 'unknown',
    launcherExitCode: options.launcherSnapshot?.exitCode ?? null,
    launcherLastError: options.launcherSnapshot?.lastError ? redactSensitiveText(options.launcherSnapshot.lastError) : '',
    currentJavaVersion: options.runtimeDiagnostics?.currentJavaVersion ? redactObject(options.runtimeDiagnostics.currentJavaVersion) : undefined,
    memoryProfile: {
      minMemoryMb: options.launcherSettings.minMemoryMb,
      maxMemoryMb: options.launcherSettings.maxMemoryMb
    },
    jvmArgsSummary: redactSensitiveText(options.launcherSettings.extraJvmArgs)
  }, null, 2)}\n`);

  if (options.runtimeDiagnostics?.javaRuntimes) {
    addEntry('java-runtimes.json', `${JSON.stringify(redactObject(options.runtimeDiagnostics.javaRuntimes.map((runtime) => ({
      path: runtime.path,
      source: runtime.source,
      executable: runtime.executable,
      exists: runtime.exists,
      version: runtime.version,
      error: runtime.error
    }))), null, 2)}\n`);
  }

  if (options.runtimeDiagnostics?.preLaunchCheck) {
    addEntry('pre-launch-check.json', `${JSON.stringify(redactObject(options.runtimeDiagnostics.preLaunchCheck), null, 2)}\n`);
  }

  if (options.instanceMetadata) {
    addEntry('instance-metadata.redacted.json', `${JSON.stringify(redactObject(options.instanceMetadata), null, 2)}\n`);
  }

  const manifest = {
    packageType: 'game-diagnostic',
    createdAt,
    versionId: options.versionId,
    includedFiles: [...includedFiles],
    notes: [
      'Logs are redacted and truncated.',
      'Save files, .env files, API keys, tokens, passwords, cookies and full databases are excluded.',
      'This package is read-only diagnostic data.'
    ]
  };
  entries.unshift({
    name: 'manifest.json',
    data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  });

  await fs.mkdir(options.outputDir, { recursive: true });
  await writeZipArchive(packagePath, entries);
  return {
    packagePath,
    fileName,
    includedFiles: ['manifest.json', ...includedFiles]
  };
}

async function listRelativeFiles(rootDir: string): Promise<string[]> {
  const files: string[] = [];
  await walk(rootDir, '');
  return files.sort();

  async function walk(currentDir: string, prefix: string): Promise<void> {
    let dirents: Array<import('node:fs').Dirent>;
    try {
      dirents = await fs.readdir(currentDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const dirent of dirents) {
      const relative = path.posix.join(prefix, dirent.name);
      const fullPath = path.join(currentDir, dirent.name);
      if (dirent.isDirectory()) {
        await walk(fullPath, relative);
      } else if (dirent.isFile()) {
        files.push(relative);
      }
    }
  }
}

function redactObject<T>(value: T): T {
  if (typeof value === 'string') return redactSensitiveText(value) as T;
  if (Array.isArray(value)) return value.map((item) => redactObject(item)) as T;
  if (value && typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      output[key] = redactObject(child);
    }
    return output as T;
  }
  return value;
}

function formatTimestamp(value: string): string {
  const date = new Date(value);
  const pad = (input: number) => String(input).padStart(2, '0');
  if (Number.isNaN(date.getTime())) return value.replace(/[^0-9A-Za-z]/g, '').slice(0, 15).padEnd(15, '0');
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}
