import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readBackupArchiveEntries, writeZipArchive } from '../desktop/backupService.js';
import { instanceMetadataStoreSchema } from './instanceMetadata.js';
import { launcherSettingsSchema } from './launcherSchemas.js';

export const CONFIG_BACKUP_MANIFEST = 'craftdeck-config-manifest.json';

const configManifestSchema = z.object({
  backupType: z.literal('craftdeck-launcher-config'),
  schemaVersion: z.literal(1),
  exportedAt: z.string(),
  includedFiles: z.array(z.string())
});

const ALLOWED_FILES = [
  'launcher-settings.json',
  'launcher-instances.json',
  'favorite-servers.json',
  'default-options.txt'
] as const;

export type LauncherConfigExportResult = {
  outputPath: string;
  includedFiles: string[];
};

export type LauncherConfigImportResult = {
  restoredFiles: string[];
  exportedAt: string;
};

export async function exportLauncherConfigBundle(options: {
  dataDir: string;
  outputPath: string;
}): Promise<LauncherConfigExportResult> {
  const entries: Array<{ name: string; data: Buffer }> = [];
  const includedFiles: string[] = [];

  for (const fileName of ALLOWED_FILES) {
    const fullPath = path.join(options.dataDir, fileName);
    const data = await fs.readFile(fullPath).catch(() => null);
    if (!data) continue;
    entries.push({ name: fileName, data });
    includedFiles.push(fileName);
  }

  const manifest = {
    backupType: 'craftdeck-launcher-config' as const,
    schemaVersion: 1 as const,
    exportedAt: new Date().toISOString(),
    includedFiles
  };
  entries.unshift({
    name: CONFIG_BACKUP_MANIFEST,
    data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  });

  await fs.mkdir(path.dirname(path.resolve(options.outputPath)), { recursive: true });
  await writeZipArchive(options.outputPath, entries);
  return { outputPath: options.outputPath, includedFiles };
}

export async function importLauncherConfigBundle(options: {
  dataDir: string;
  bundlePath: string;
}): Promise<LauncherConfigImportResult> {
  const byName = await readBackupArchiveEntries(options.bundlePath);
  const manifestBuf = byName.get(CONFIG_BACKUP_MANIFEST);
  if (!manifestBuf) {
    throw new Error('所选压缩包不是有效的 CraftDeck 启动器配置备份');
  }
  const manifest = configManifestSchema.parse(JSON.parse(manifestBuf.toString('utf8')));

  const allowedSet = new Set<string>(ALLOWED_FILES);
  const restoredFiles: string[] = [];
  await fs.mkdir(options.dataDir, { recursive: true });

  for (const [name, data] of byName.entries()) {
    if (name === CONFIG_BACKUP_MANIFEST) continue;
    if (!allowedSet.has(name)) continue;
    if (data.length > 4 * 1024 * 1024) continue;

    // Validate structured JSON before replacing user files
    if (name === 'launcher-settings.json') {
      const parsed = launcherSettingsSchema.parse(JSON.parse(data.toString('utf8')));
      await fs.writeFile(path.join(options.dataDir, name), `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
      restoredFiles.push(name);
      continue;
    }
    if (name === 'launcher-instances.json') {
      const parsed = instanceMetadataStoreSchema.parse(JSON.parse(data.toString('utf8')));
      await fs.writeFile(path.join(options.dataDir, name), `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
      restoredFiles.push(name);
      continue;
    }
    if (name === 'favorite-servers.json') {
      JSON.parse(data.toString('utf8'));
    }
    await fs.writeFile(path.join(options.dataDir, name), data);
    restoredFiles.push(name);
  }

  return {
    restoredFiles,
    exportedAt: manifest.exportedAt
  };
}
