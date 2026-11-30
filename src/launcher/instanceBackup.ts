import fs from 'node:fs/promises';
import path from 'node:path';
import type { Entry } from '@zip.js/zip.js/index-native.js';
import { z } from 'zod';
import { INSTALLATION_RECORD_NAME } from './installation/gameInstallationService.js';
import { validateMinecraftRoot } from './launcherSettings.js';
import { validateInstanceVersionId } from './instanceMetadata.js';
import {
  collectDirectoryFileSpecs,
  commitStagedDirectory,
  createRestoreStagingPath,
  extractZipFileEntry,
  isSameNormalizedPath,
  pathExists,
  readZipEntryBuffer,
  resolveInside,
  withBackupZipEntries,
  writeStreamingZip
} from './streamingBackupZip.js';

export const instanceBackupManifestSchema = z.object({
  backupType: z.literal('launcher-instance'),
  versionId: z.string().min(1),
  createdAt: z.string(),
  fileCount: z.number().int().min(0),
  sizeBytes: z.number().int().min(0),
  hasSeparateGameDir: z.boolean().optional()
});

export type InstanceBackupManifest = z.infer<typeof instanceBackupManifestSchema>;

export type CreateInstanceBackupResult = {
  backupPath: string;
  manifest: InstanceBackupManifest;
  sizeBytes: number;
};

export type RestoreInstanceBackupResult = {
  backupPath: string;
  restoredVersionId: string;
  targetVersionPath: string;
  restoredFiles: string[];
};

export async function createInstanceBackup(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  backupDir: string;
  now?: () => string;
}): Promise<CreateInstanceBackupResult> {
  const root = validateMinecraftRoot(options.minecraftRoot);
  const versionId = validateInstanceVersionId(options.versionId);
  const versionPath = path.join(root, 'versions', versionId);
  await assertDirectory(versionPath, 'instance');

  const createdAt = options.now?.() ?? new Date().toISOString();
  const instanceCollected = await collectDirectoryFileSpecs(versionPath, 'instance');
  const files = [...instanceCollected.files];
  let fileCount = instanceCollected.fileCount;
  let sizeBytes = instanceCollected.sizeBytes;
  let hasSeparateGameDir = false;

  if (options.gameDirectory && await assertOptionalDirectory(options.gameDirectory)) {
    const [realRoot, realVersion, realGameDir] = await Promise.all([
      realpathOrResolve(root),
      realpathOrResolve(versionPath),
      realpathOrResolve(options.gameDirectory)
    ]);
    // Never bundle a shared .minecraft root or re-bundle versions/<id> twice.
    if (!isSameNormalizedPath(realGameDir, realRoot)
      && !isSameNormalizedPath(realGameDir, realVersion)
      && !isParentPath(realGameDir, realRoot)) {
      const gameDirCollected = await collectDirectoryFileSpecs(realGameDir, 'gameDir');
      files.push(...gameDirCollected.files);
      fileCount += gameDirCollected.fileCount;
      sizeBytes += gameDirCollected.sizeBytes;
      hasSeparateGameDir = true;
    }
  }

  const manifest: InstanceBackupManifest = instanceBackupManifestSchema.parse({
    backupType: 'launcher-instance',
    versionId,
    createdAt,
    fileCount,
    sizeBytes,
    ...(hasSeparateGameDir ? { hasSeparateGameDir: true } : {})
  });
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  const backupPath = path.join(
    options.backupDir,
    `instance-${sanitizeBackupName(versionId)}-${formatBackupTimestamp(createdAt)}.zip`
  );
  await writeStreamingZip(backupPath, manifestJson, files);
  const stat = await fs.stat(backupPath);
  return { backupPath, manifest, sizeBytes: stat.size };
}

export async function restoreInstanceBackup(options: {
  minecraftRoot: string;
  backupPath: string;
  restoreVersionId?: string;
  overwrite?: boolean;
}): Promise<RestoreInstanceBackupResult> {
  const root = validateMinecraftRoot(options.minecraftRoot);
  return withBackupZipEntries(options.backupPath, async (entries) => {
    const manifest = await parseInstanceBackupManifest(entries);
    validateInstanceBackupEntries(entries);
    const restoredVersionId = validateInstanceVersionId(options.restoreVersionId || manifest.versionId);
    const targetVersionPath = path.join(root, 'versions', restoredVersionId);
    if (await pathExists(targetVersionPath) && !options.overwrite) {
      throw new Error(`Instance already exists: ${restoredVersionId}`);
    }

    await fs.mkdir(path.dirname(targetVersionPath), { recursive: true });
    const stagingDir = createRestoreStagingPath(targetVersionPath);
    const restoredFiles: string[] = [];
    const seenRelative = new Set<string>();
    try {
      await fs.mkdir(stagingDir, { recursive: true });
      for (const entry of entries) {
        if (entry.directory || entry.filename === 'manifest.json') continue;
        if (entry.filename.startsWith('instance/')) {
          const relative = entry.filename.slice('instance/'.length);
          if (!relative) continue;
          const target = resolveInside(stagingDir, relative);
          await extractZipFileEntry(entry, target);
          seenRelative.add(relative.toLowerCase());
          restoredFiles.push(relative);
        }
      }
      for (const entry of entries) {
        if (entry.directory || !entry.filename.startsWith('gameDir/')) continue;
        const relative = entry.filename.slice('gameDir/'.length);
        if (!relative || seenRelative.has(relative.toLowerCase())) continue;
        const target = resolveInside(stagingDir, relative);
        await extractZipFileEntry(entry, target);
        seenRelative.add(relative.toLowerCase());
        restoredFiles.push(relative);
      }

      if (restoredVersionId !== manifest.versionId) {
        await renameRestoredVersionFiles(stagingDir, manifest.versionId, restoredVersionId);
      }
      await updateRestoredInstallationRecord(stagingDir, restoredVersionId, targetVersionPath);

      await commitStagedDirectory({
        stagingDir,
        targetDir: targetVersionPath,
        overwrite: Boolean(options.overwrite),
        alreadyExistsError: `Instance already exists: ${restoredVersionId}`
      });
    } finally {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }

    return {
      backupPath: options.backupPath,
      restoredVersionId,
      targetVersionPath,
      restoredFiles
    };
  });
}

async function parseInstanceBackupManifest(entries: readonly Entry[]): Promise<InstanceBackupManifest> {
  const entry = entries.find((item) => item.filename === 'manifest.json');
  if (!entry) throw new Error('Instance backup manifest.json is missing');
  try {
    const raw = await readZipEntryBuffer(entry);
    return instanceBackupManifestSchema.parse(JSON.parse(raw.toString('utf8')));
  } catch (error) {
    throw new Error(`Invalid instance backup manifest: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function validateInstanceBackupEntries(entries: readonly Entry[]): void {
  for (const entry of entries) {
    const name = entry.filename;
    if (name !== 'manifest.json' && !name.startsWith('instance/') && !name.startsWith('gameDir/')) {
      throw new Error(`Unsafe or unsupported instance backup entry: ${name}`);
    }
  }
}

async function renameRestoredVersionFiles(
  stagingDir: string,
  oldVersionId: string,
  newVersionId: string
): Promise<void> {
  for (const ext of ['.json', '.jar'] as const) {
    const source = path.join(stagingDir, `${oldVersionId}${ext}`);
    const target = path.join(stagingDir, `${newVersionId}${ext}`);
    if ((await pathExists(source)) && !(await pathExists(target))) {
      await fs.rename(source, target);
    }
    if (ext === '.json' && await pathExists(target)) {
      try {
        const parsed = JSON.parse(await fs.readFile(target, 'utf8')) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.id === 'string') {
          parsed.id = newVersionId;
          await fs.writeFile(target, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
        }
      } catch {
        // Leave malformed JSON as-is.
      }
    }
  }
}

async function updateRestoredInstallationRecord(
  stagingDir: string,
  restoredVersionId: string,
  targetVersionPath: string
): Promise<void> {
  const recordPath = path.join(stagingDir, INSTALLATION_RECORD_NAME);
  if (!(await pathExists(recordPath))) return;
  try {
    const parsed = JSON.parse(await fs.readFile(recordPath, 'utf8')) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      parsed.instanceId = restoredVersionId;
      parsed.gameDir = targetVersionPath;
      await fs.writeFile(recordPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
    }
  } catch {
    // Ignore non-JSON marker files.
  }
}

async function assertDirectory(value: string, label: string): Promise<void> {
  const stat = await fs.stat(value);
  if (!stat.isDirectory()) throw new Error(`${label} must be a directory`);
}

async function assertOptionalDirectory(value: string): Promise<boolean> {
  try {
    return (await fs.stat(value)).isDirectory();
  } catch {
    return false;
  }
}

async function realpathOrResolve(value: string): Promise<string> {
  try {
    return await fs.realpath(value);
  } catch {
    return path.resolve(value);
  }
}

function isParentPath(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return Boolean(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
}

function sanitizeBackupName(value: string): string {
  return value.replace(/[^0-9A-Za-z._-]+/g, '_').slice(0, 80) || 'instance';
}

function formatBackupTimestamp(value: string): string {
  const date = new Date(value);
  const pad = (input: number) => String(input).padStart(2, '0');
  if (Number.isNaN(date.getTime())) {
    return value.replace(/[^0-9A-Za-z]/g, '').slice(0, 15).padEnd(15, '0');
  }
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    '-',
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds())
  ].join('');
}
