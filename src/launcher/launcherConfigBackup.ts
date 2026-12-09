import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readBackupArchiveEntries, writeZipArchive } from '../desktop/backupService.js';
import { instanceMetadataStoreSchema } from './instanceMetadata.js';
import { launcherSettingsSchema } from './launcherSchemas.js';
import { favoriteServerSchema } from './serverListManager.js';

export const CONFIG_BACKUP_MANIFEST = 'craftdeck-config-manifest.json';

const configManifestSchema = z.object({
  backupType: z.literal('craftdeck-launcher-config'),
  schemaVersion: z.literal(1),
  exportedAt: z.string(),
  includedFiles: z.array(z.string())
});

const favoriteServersBackupSchema = z.union([
  z.object({ servers: z.array(favoriteServerSchema).max(100) }),
  z.array(favoriteServerSchema).max(100)
]);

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

function sanitizeSettingsForExport(raw: Record<string, unknown>): Record<string, unknown> {
  const safe = { ...raw };
  // Never export credentials, machine-specific executable/root paths, or potentially secret JVM args
  safe.voiceTurnCredential = '';
  safe.voiceTurnUsername = '';
  safe.voiceSignalingUrl = '';
  safe.voiceTurnUrl = '';
  safe.httpProxyUrl = '';
  safe.contentMirrorUrl = '';
  safe.minecraftRoot = '';
  safe.javaPath = '';
  safe.extraJvmArgs = '';
  return safe;
}

function sanitizeInstancesForExport(raw: Record<string, unknown>): Record<string, unknown> {
  const parsed = instanceMetadataStoreSchema.parse(raw);
  const nextInstances: Record<string, typeof parsed.instances[string]> = {};
  for (const [id, meta] of Object.entries(parsed.instances)) {
    nextInstances[id] = {
      ...meta,
      customJavaPath: '',
      customJvmArgs: '',
      iconPath: ''
    };
  }
  return { instances: nextInstances };
}

async function writeFileAtomic(targetPath: string, data: Buffer | string): Promise<void> {
  const tmpPath = `${targetPath}.craftdeck-tmp-${randomUUID()}`;
  try {
    await fs.writeFile(tmpPath, data);
    await fs.rename(tmpPath, targetPath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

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
    if (fileName === 'launcher-settings.json') {
      try {
        const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
        const sanitized = sanitizeSettingsForExport(parsed);
        entries.push({ name: fileName, data: Buffer.from(`${JSON.stringify(sanitized, null, 2)}\n`, 'utf8') });
        includedFiles.push(fileName);
        continue;
      } catch {
        continue;
      }
    }
    if (fileName === 'launcher-instances.json') {
      try {
        const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
        const sanitized = sanitizeInstancesForExport(parsed);
        entries.push({ name: fileName, data: Buffer.from(`${JSON.stringify(sanitized, null, 2)}\n`, 'utf8') });
        includedFiles.push(fileName);
        continue;
      } catch {
        continue;
      }
    }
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
  const allowedWithManifest = new Set<string>([CONFIG_BACKUP_MANIFEST, ...ALLOWED_FILES]);
  const byName = await readBackupArchiveEntries(options.bundlePath, {
    maxArchiveBytes: 8 * 1024 * 1024,
    maxEntryCount: 32,
    maxEntryBytes: 4 * 1024 * 1024,
    maxTotalUncompressedBytes: 8 * 1024 * 1024,
    entryNameFilter: (name) => allowedWithManifest.has(name)
  });
  const manifestBuf = byName.get(CONFIG_BACKUP_MANIFEST);
  if (!manifestBuf) {
    throw new Error('所选压缩包不是有效的 CraftDeck 启动器配置备份');
  }
  const manifest = configManifestSchema.parse(JSON.parse(manifestBuf.toString('utf8')));

  const allowedSet = new Set<string>(ALLOWED_FILES);
  const stagedWrites: Array<{ name: string; content: Buffer | string }> = [];
  await fs.mkdir(options.dataDir, { recursive: true });

  // Read existing local settings & instances so we NEVER let an untrusted backup overwrite
  // execution-controlling or opt-in security fields (javaPath, extraJvmArgs, minecraftRoot, proxies, multiplayer, voice relay/hotkey).
  const existingSettingsRaw = await fs.readFile(path.join(options.dataDir, 'launcher-settings.json'), 'utf8').catch(() => null);
  const existingSettings = existingSettingsRaw
    ? launcherSettingsSchema.parse(JSON.parse(existingSettingsRaw))
    : launcherSettingsSchema.parse({});

  for (const [name, data] of byName.entries()) {
    if (name === CONFIG_BACKUP_MANIFEST) continue;
    if (!allowedSet.has(name)) continue;
    if (data.length > 4 * 1024 * 1024) continue;

    if (name === 'launcher-settings.json') {
      const incoming = launcherSettingsSchema.parse(JSON.parse(data.toString('utf8')));
      const merged = launcherSettingsSchema.parse({
        ...incoming,
        minecraftRoot: existingSettings.minecraftRoot,
        javaPath: existingSettings.javaPath,
        extraJvmArgs: existingSettings.extraJvmArgs,
        allowTemurinGithubProxies: existingSettings.allowTemurinGithubProxies,
        enableMultiplayer: existingSettings.enableMultiplayer,
        voiceSignalingUrl: existingSettings.voiceSignalingUrl,
        voiceTurnUrl: existingSettings.voiceTurnUrl,
        voiceTurnUsername: existingSettings.voiceTurnUsername,
        voiceTurnCredential: existingSettings.voiceTurnCredential,
        voiceMuteHotkey: existingSettings.voiceMuteHotkey,
        httpProxyUrl: existingSettings.httpProxyUrl,
        contentMirrorUrl: existingSettings.contentMirrorUrl
      });
      stagedWrites.push({ name, content: `${JSON.stringify(merged, null, 2)}\n` });
      continue;
    }
    if (name === 'launcher-instances.json') {
      const parsed = instanceMetadataStoreSchema.parse(JSON.parse(data.toString('utf8')));
      const safeInstances: Record<string, typeof parsed.instances[string]> = {};
      for (const [id, meta] of Object.entries(parsed.instances)) {
        safeInstances[id] = {
          ...meta,
          customJavaPath: '',
          customJvmArgs: '',
          iconPath: ''
        };
      }
      stagedWrites.push({ name, content: `${JSON.stringify({ instances: safeInstances }, null, 2)}\n` });
      continue;
    }
    if (name === 'favorite-servers.json') {
      const validated = favoriteServersBackupSchema.parse(JSON.parse(data.toString('utf8')));
      stagedWrites.push({ name, content: `${JSON.stringify(validated, null, 2)}\n` });
      continue;
    }
    stagedWrites.push({ name, content: data });
  }

  const restoredFiles: string[] = [];
  for (const item of stagedWrites) {
    await writeFileAtomic(path.join(options.dataDir, item.name), item.content);
    restoredFiles.push(item.name);
  }

  return {
    restoredFiles,
    exportedAt: manifest.exportedAt
  };
}
