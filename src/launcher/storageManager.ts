import fs from 'node:fs/promises';
import path from 'node:path';

export type InstanceStorageSummary = {
  versionId: string;
  gameDir: string;
  modsBytes: number;
  savesBytes: number;
  logsBytes: number;
  trashBytes: number;
  screenshotsBytes: number;
  totalBytes: number;
};

export type LauncherStorageReport = {
  totalBytes: number;
  modsBytes: number;
  savesBytes: number;
  logsBytes: number;
  trashBytes: number;
  screenshotsBytes: number;
  backupsBytes: number;
  perInstance: InstanceStorageSummary[];
};

export type StorageCleanTarget = 'trash' | 'logs' | 'backups';

export type StorageCleanResult = {
  target: StorageCleanTarget;
  deletedFiles: number;
  freedBytes: number;
};

async function directorySizeBytes(dirPath: string): Promise<number> {
  let total = 0;
  let dirents: Array<import('node:fs').Dirent>;
  try {
    dirents = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const dirent of dirents) {
    const fullPath = path.join(dirPath, dirent.name);
    if (dirent.isDirectory()) {
      total += await directorySizeBytes(fullPath);
    } else if (dirent.isFile()) {
      const stat = await fs.stat(fullPath).catch(() => undefined);
      if (stat) total += stat.size;
    }
  }
  return total;
}

async function countAndRemovePath(targetPath: string): Promise<{ files: number; bytes: number }> {
  const stat = await fs.lstat(targetPath).catch(() => undefined);
  if (!stat) return { files: 0, bytes: 0 };
  if (stat.isDirectory()) {
    let files = 0;
    let bytes = 0;
    const dirents = await fs.readdir(targetPath, { withFileTypes: true }).catch(() => []);
    for (const dirent of dirents) {
      const child = await countAndRemovePath(path.join(targetPath, dirent.name));
      files += child.files;
      bytes += child.bytes;
    }
    await fs.rm(targetPath, { recursive: true, force: true }).catch(() => undefined);
    return { files, bytes };
  }
  const bytes = stat.size;
  await fs.rm(targetPath, { force: true }).catch(() => undefined);
  return { files: 1, bytes };
}

export async function analyzeLauncherStorage(options: {
  minecraftRoot: string;
  instances: Array<{ versionId: string; gameDir: string }>;
  backupDirs: string[];
}): Promise<LauncherStorageReport> {
  const seenDirs = new Set<string>();
  const perInstance: InstanceStorageSummary[] = [];

  let modsBytes = 0;
  let savesBytes = 0;
  let logsBytes = 0;
  let trashBytes = 0;
  let screenshotsBytes = 0;

  for (const inst of options.instances) {
    const resolved = path.resolve(inst.gameDir);
    const key = resolved.toLowerCase();
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);

    const [mods, saves, logs, crashes, trash, screenshots] = await Promise.all([
      directorySizeBytes(path.join(resolved, 'mods')),
      directorySizeBytes(path.join(resolved, 'saves')),
      directorySizeBytes(path.join(resolved, 'logs')),
      directorySizeBytes(path.join(resolved, 'crash-reports')),
      directorySizeBytes(path.join(resolved, '.companion-trash')),
      directorySizeBytes(path.join(resolved, 'screenshots'))
    ]);
    const instLogs = logs + crashes;
    const instTotal = mods + saves + instLogs + trash + screenshots;
    modsBytes += mods;
    savesBytes += saves;
    logsBytes += instLogs;
    trashBytes += trash;
    screenshotsBytes += screenshots;
    perInstance.push({
      versionId: inst.versionId,
      gameDir: resolved,
      modsBytes: mods,
      savesBytes: saves,
      logsBytes: instLogs,
      trashBytes: trash,
      screenshotsBytes: screenshots,
      totalBytes: instTotal
    });
  }

  // Also include shared root directories if not already counted as an instance dir
  const rootResolved = path.resolve(options.minecraftRoot);
  if (options.minecraftRoot.trim() && !seenDirs.has(rootResolved.toLowerCase())) {
    const [rootLogs, rootCrashes, rootTrash] = await Promise.all([
      directorySizeBytes(path.join(rootResolved, 'logs')),
      directorySizeBytes(path.join(rootResolved, 'crash-reports')),
      directorySizeBytes(path.join(rootResolved, '.companion-trash'))
    ]);
    logsBytes += rootLogs + rootCrashes;
    trashBytes += rootTrash;
  }

  let backupsBytes = 0;
  for (const dir of options.backupDirs) {
    backupsBytes += await directorySizeBytes(dir);
  }

  perInstance.sort((a, b) => b.totalBytes - a.totalBytes);
  return {
    totalBytes: modsBytes + savesBytes + logsBytes + trashBytes + screenshotsBytes + backupsBytes,
    modsBytes,
    savesBytes,
    logsBytes,
    trashBytes,
    screenshotsBytes,
    backupsBytes,
    perInstance
  };
}

async function isRealSubDirectoryInside(parentDir: string, childDir: string): Promise<boolean> {
  try {
    const lstat = await fs.lstat(childDir);
    if (lstat.isSymbolicLink() || !lstat.isDirectory()) return false;
    const realParent = await fs.realpath(parentDir);
    const realChild = await fs.realpath(childDir);
    const normP = process.platform === 'win32' ? realParent.toLowerCase() : realParent;
    const normC = process.platform === 'win32' ? realChild.toLowerCase() : realChild;
    return normC.startsWith(`${normP}${path.sep}`);
  } catch {
    return false;
  }
}

export async function cleanStorageTarget(options: {
  minecraftRoot: string;
  gameDirs: string[];
  backupDirs: string[];
  target: StorageCleanTarget;
  keepRecentBackups?: number;
}): Promise<StorageCleanResult> {
  const uniqueGameDirs = Array.from(
    new Set(
      [options.minecraftRoot, ...options.gameDirs]
        .filter((d) => typeof d === 'string' && d.trim())
        .map((d) => path.resolve(d))
    )
  );

  let deletedFiles = 0;
  let freedBytes = 0;

  if (options.target === 'trash') {
    for (const dir of uniqueGameDirs) {
      const trashDir = path.join(dir, '.companion-trash');
      if (!(await isRealSubDirectoryInside(dir, trashDir))) continue;
      const dirents = await fs.readdir(trashDir, { withFileTypes: true }).catch(() => []);
      for (const dirent of dirents) {
        if (dirent.isSymbolicLink()) continue;
        const res = await countAndRemovePath(path.join(trashDir, dirent.name));
        deletedFiles += res.files;
        freedBytes += res.bytes;
      }
    }
    return { target: 'trash', deletedFiles, freedBytes };
  }

  if (options.target === 'logs') {
    for (const dir of uniqueGameDirs) {
      // Remove archived .log.gz / .log.1 etc., keep active latest.log
      const logsDir = path.join(dir, 'logs');
      if (await isRealSubDirectoryInside(dir, logsDir)) {
        const logEntries = await fs.readdir(logsDir, { withFileTypes: true }).catch(() => []);
        for (const entry of logEntries) {
          if (entry.isSymbolicLink() || !entry.isFile()) continue;
          if (entry.name.toLowerCase() === 'latest.log') continue;
          if (/\.(gz|log|txt)$/i.test(entry.name)) {
            const res = await countAndRemovePath(path.join(logsDir, entry.name));
            deletedFiles += res.files;
            freedBytes += res.bytes;
          }
        }
      }
      // Keep newest 3 crash reports, remove older ones
      const crashDir = path.join(dir, 'crash-reports');
      if (await isRealSubDirectoryInside(dir, crashDir)) {
        const crashEntries = await fs.readdir(crashDir, { withFileTypes: true }).catch(() => []);
        const crashFiles: Array<{ fullPath: string; mtimeMs: number }> = [];
        for (const entry of crashEntries) {
          if (entry.isSymbolicLink() || !entry.isFile()) continue;
          const fullPath = path.join(crashDir, entry.name);
          const stat = await fs.lstat(fullPath).catch(() => undefined);
          if (stat && !stat.isSymbolicLink()) crashFiles.push({ fullPath, mtimeMs: stat.mtimeMs });
        }
        crashFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const old of crashFiles.slice(3)) {
          const res = await countAndRemovePath(old.fullPath);
          deletedFiles += res.files;
          freedBytes += res.bytes;
        }
      }
    }
    return { target: 'logs', deletedFiles, freedBytes };
  }

  // target === 'backups': keep newest N files in each backup directory
  const keepRecent = Math.max(1, options.keepRecentBackups ?? 3);
  for (const dir of options.backupDirs) {
    const dirStat = await fs.lstat(dir).catch(() => null);
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    const files: Array<{ fullPath: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      const fullPath = path.join(dir, entry.name);
      const stat = await fs.lstat(fullPath).catch(() => undefined);
      if (stat && !stat.isSymbolicLink()) files.push({ fullPath, mtimeMs: stat.mtimeMs });
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const old of files.slice(keepRecent)) {
      const res = await countAndRemovePath(old.fullPath);
      deletedFiles += res.files;
      freedBytes += res.bytes;
    }
  }
  return { target: 'backups', deletedFiles, freedBytes };
}
