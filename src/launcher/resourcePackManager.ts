import fs from 'node:fs/promises';
import path from 'node:path';
import { ZipReader } from '@zip.js/zip.js/index-native.js';
import { z } from 'zod';
import { writeZipArchive, type ZipArchiveEntry } from '../desktop/backupService.js';
import { NodeRandomAccessReader } from '../localization/nodeRandomAccessReader.js';
import { getInstanceGameDirectory } from './instanceManager.js';
import { readZipEntryBuffer } from './streamingBackupZip.js';

export type ResourcePackInfo = {
  fileName: string;
  filePath: string;
  type: 'zip' | 'folder';
  sizeBytes: number;
  modifiedAt: string;
  hasPackMcmeta: boolean;
  packFormat?: number;
  description?: string;
  enabled: boolean;
  /** 0 = highest visual priority (top of in-game selected list); undefined when disabled. */
  priority?: number;
};

export type PackToggleResult = {
  packFileName: string;
  enabled: boolean;
  enabledPacks: string[];
  backupPath: string;
  optionsPath: string;
};

export type ResourcePackBackupManifest = {
  backupType: 'resource-pack';
  versionId: string;
  packFileName: string;
  packType: 'zip' | 'folder';
  createdAt: string;
  fileCount: number;
  sizeBytes: number;
};

export type ResourcePackBackupResult = {
  backupPath: string;
  manifest: ResourcePackBackupManifest;
};

const resourcePackBackupManifestSchema = z.object({
  backupType: z.literal('resource-pack'),
  versionId: z.string().min(1),
  packFileName: z.string().min(1),
  packType: z.enum(['zip', 'folder']),
  createdAt: z.string().min(1),
  fileCount: z.number().int().min(0),
  sizeBytes: z.number().int().min(0)
});

export async function listResourcePacks(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
}): Promise<ResourcePackInfo[]> {
  const resourcepacksDir = getResourcepacksDir(options.minecraftRoot, options.versionId, options.gameDirectory);
  const enabledPacks = await readEnabledResourcePacks(getOptionsPath(options.minecraftRoot, options.versionId, options.gameDirectory));
  let dirents: Array<import('node:fs').Dirent>;
  try {
    dirents = await fs.readdir(resourcepacksDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }

  const enabledFilePacks = enabledPacks.filter((entry) => entry !== 'vanilla' && entry !== 'fabric' && entry !== 'mod_resources');
  const packs: ResourcePackInfo[] = [];
  for (const dirent of dirents) {
    if (!dirent.isDirectory() && !(dirent.isFile() && dirent.name.toLowerCase().endsWith('.zip'))) continue;
    const filePath = path.join(resourcepacksDir, dirent.name);
    const type = dirent.isDirectory() ? 'folder' : 'zip';
    const summary = type === 'folder' ? await summarizeDirectory(filePath) : await summarizeFile(filePath);
    const metadata = await readPackMcmeta(filePath, type);
    const matchIndex = enabledFilePacks.findIndex((entry) => isPackEntryMatch(entry, dirent.name));
    const enabled = matchIndex >= 0;
    const priority = enabled ? enabledFilePacks.length - 1 - matchIndex : undefined;
    packs.push({
      fileName: dirent.name,
      filePath,
      type,
      sizeBytes: summary.sizeBytes,
      modifiedAt: summary.modifiedAt,
      hasPackMcmeta: metadata.hasPackMcmeta,
      packFormat: metadata.packFormat,
      description: metadata.description,
      enabled,
      ...(priority !== undefined ? { priority } : {})
    });
  }
  return packs.sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    if (a.priority !== undefined && b.priority !== undefined && a.priority !== b.priority) {
      return a.priority - b.priority;
    }
    return a.fileName.toLowerCase().localeCompare(b.fileName.toLowerCase());
  });
}

/**
 * Reorders an enabled resource pack in `options.txt`.
 * In Minecraft's `resourcePacks:[...]` array, later entries override earlier entries (higher priority).
 * Moving `'up'` increases priority (moves toward the end of the array); `'down'` decreases priority.
 */
export async function reorderResourcePack(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  packFileName: string;
  direction: 'up' | 'down';
  backupDir: string;
  now?: () => string;
}): Promise<PackToggleResult> {
  const packFileName = validatePackFileName(options.packFileName);
  const optionsPath = getOptionsPath(options.minecraftRoot, options.versionId, options.gameDirectory);
  const original = await readOptionsText(optionsPath);
  const enabledPacks = parseResourcePacksLine(original);
  const idx = enabledPacks.findIndex((entry) => isPackEntryMatch(entry, packFileName));
  if (idx < 0) {
    throw new Error('请先启用该材质包再调整加载优先级');
  }

  const next = [...enabledPacks];
  const isUserPack = (entry: string) => entry !== 'vanilla' && entry !== 'fabric' && entry !== 'mod_resources';
  if (options.direction === 'up') {
    for (let j = idx + 1; j < next.length; j += 1) {
      if (isUserPack(next[j]!)) {
        [next[idx], next[j]] = [next[j]!, next[idx]!];
        break;
      }
    }
  } else {
    for (let j = idx - 1; j >= 0; j -= 1) {
      if (isUserPack(next[j]!)) {
        [next[idx], next[j]] = [next[j]!, next[idx]!];
        break;
      }
    }
  }

  const nextText = replaceResourcePacksLine(original, next);
  const backupPath = await backupOptionsFile({
    sourcePath: optionsPath,
    backupDir: options.backupDir,
    versionId: options.versionId,
    prefix: 'options-resourcepacks',
    now: options.now
  });
  await fs.mkdir(path.dirname(optionsPath), { recursive: true });
  await fs.writeFile(optionsPath, nextText, 'utf8');
  return {
    packFileName,
    enabled: true,
    enabledPacks: next,
    backupPath,
    optionsPath
  };
}

export async function setResourcePackEnabled(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  packFileName: string;
  enabled: boolean;
  backupDir: string;
  now?: () => string;
}): Promise<PackToggleResult> {
  const packFileName = validatePackFileName(options.packFileName);
  const packPath = path.join(getResourcepacksDir(options.minecraftRoot, options.versionId, options.gameDirectory), packFileName);
  await assertPackExists(packPath);
  const optionsPath = getOptionsPath(options.minecraftRoot, options.versionId, options.gameDirectory);
  const original = await readOptionsText(optionsPath);
  const enabledPacks = parseResourcePacksLine(original);
  const basePacks = enabledPacks.length > 0 ? enabledPacks : (options.enabled ? ['vanilla'] : []);
  const filtered = basePacks.filter((pack) => !isPackEntryMatch(pack, packFileName));
  const next = options.enabled
    ? [...filtered, `file/${packFileName}`]
    : filtered;
  const nextText = replaceResourcePacksLine(original, next);
  const backupPath = await backupOptionsFile({
    sourcePath: optionsPath,
    backupDir: options.backupDir,
    versionId: options.versionId,
    prefix: 'options-resourcepacks',
    now: options.now
  });
  await fs.mkdir(path.dirname(optionsPath), { recursive: true });
  await fs.writeFile(optionsPath, nextText, 'utf8');
  return {
    packFileName,
    enabled: options.enabled,
    enabledPacks: next,
    backupPath,
    optionsPath
  };
}

export async function backupResourcePack(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  packFileName: string;
  backupDir: string;
  now?: () => string;
}): Promise<ResourcePackBackupResult> {
  const packFileName = validatePackFileName(options.packFileName);
  const sourcePath = path.join(getResourcepacksDir(options.minecraftRoot, options.versionId, options.gameDirectory), packFileName);
  const stat = await fs.stat(sourcePath);
  if (!stat.isDirectory() && !stat.isFile()) throw new Error('resource pack must be a file or directory');
  const packType = stat.isDirectory() ? 'folder' : 'zip';
  const createdAt = options.now?.() ?? new Date().toISOString();
  const timestamp = formatTimestamp(createdAt);
  const backupPath = path.join(
    options.backupDir,
    `resourcepack-${sanitizeFilePart(options.versionId)}-${sanitizeFilePart(packFileName)}-${timestamp}.zip`
  );
  const entries: ZipArchiveEntry[] = [];
  const summary = packType === 'folder'
    ? await collectDirectoryEntries(sourcePath, 'resourcepack', entries)
    : await collectFileEntry(sourcePath, `resourcepack/${packFileName}`, entries);
  const manifest: ResourcePackBackupManifest = {
    backupType: 'resource-pack',
    versionId: options.versionId,
    packFileName,
    packType,
    createdAt,
    fileCount: summary.fileCount,
    sizeBytes: summary.sizeBytes
  };
  entries.unshift({
    name: 'manifest.json',
    data: Buffer.from(`${JSON.stringify(resourcePackBackupManifestSchema.parse(manifest), null, 2)}\n`, 'utf8')
  });
  await fs.mkdir(options.backupDir, { recursive: true });
  await writeZipArchive(backupPath, entries);
  return { backupPath, manifest };
}

export function getResourcepacksDir(minecraftRoot: string, versionId: string, gameDirectory?: string): string {
  return path.join(getInstanceGameDirectory(minecraftRoot, versionId, gameDirectory), 'resourcepacks');
}

export function validatePackFileName(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('/') || trimmed.includes('\\') || trimmed === '.' || trimmed === '..') {
    throw new Error('fileName must be a resource pack file name, not a path');
  }
  return trimmed;
}

async function readEnabledResourcePacks(optionsPath: string): Promise<string[]> {
  try {
    return parseResourcePacksLine(await fs.readFile(optionsPath, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    return [];
  }
}

function parseResourcePacksLine(text: string): string[] {
  const match = text.match(/^resourcePacks:(.*)$/m);
  if (!match) return [];
  try {
    const parsed = JSON.parse(match[1].trim()) as unknown;
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
      throw new Error('resourcePacks must be a string array');
    }
    return parsed;
  } catch (error) {
    throw new Error(`Unable to parse resourcePacks in options.txt: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function replaceResourcePacksLine(text: string, packs: string[]): string {
  const line = `resourcePacks:${JSON.stringify(packs)}`;
  if (/^resourcePacks:.*$/m.test(text)) return text.replace(/^resourcePacks:.*$/m, line);
  if (!text) return `${line}\n`;
  return text.endsWith('\n') ? `${text}${line}\n` : `${text}\n${line}\n`;
}

async function readOptionsText(optionsPath: string): Promise<string> {
  try {
    return await fs.readFile(optionsPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return '';
  }
}

function getOptionsPath(minecraftRoot: string, versionId: string, gameDirectory?: string): string {
  return path.join(getInstanceGameDirectory(minecraftRoot, versionId, gameDirectory), 'options.txt');
}

function isPackEntryMatch(entry: string, packFileName: string): boolean {
  return entry === packFileName || entry === `file/${packFileName}`;
}

async function readPackMcmeta(
  packPath: string,
  type: 'zip' | 'folder'
): Promise<{ hasPackMcmeta: boolean; packFormat?: number; description?: string }> {
  try {
    const raw = type === 'folder'
      ? await fs.readFile(path.join(packPath, 'pack.mcmeta'), 'utf8')
      : await readPackMcmetaFromZip(packPath);
    if (!raw) return { hasPackMcmeta: false };
    const parsed = JSON.parse(raw) as { pack?: { pack_format?: unknown; description?: unknown } };
    return {
      hasPackMcmeta: true,
      packFormat: typeof parsed.pack?.pack_format === 'number' ? parsed.pack.pack_format : undefined,
      description: normalizeDescription(parsed.pack?.description)
    };
  } catch {
    return { hasPackMcmeta: false };
  }
}

async function readPackMcmetaFromZip(packPath: string): Promise<string | undefined> {
  const reader = new NodeRandomAccessReader(packPath);
  const zip = new ZipReader(reader, {
    useWebWorkers: false,
    checkSignature: true,
    checkOverlappingEntry: true
  });
  try {
    await reader.init();
    for await (const entry of zip.getEntriesGenerator()) {
      if (!entry.directory && entry.filename === 'pack.mcmeta') {
        const buffer = await readZipEntryBuffer(entry, 256 * 1024);
        return buffer.toString('utf8');
      }
    }
    return undefined;
  } finally {
    try {
      await zip.close();
    } finally {
      await reader.close();
    }
  }
}

function normalizeDescription(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') return JSON.stringify(value);
  return undefined;
}

async function assertPackExists(packPath: string): Promise<void> {
  const stat = await fs.stat(packPath);
  if (!stat.isDirectory() && !stat.isFile()) throw new Error('resource pack must be a file or directory');
}

export async function backupOptionsFile(options: {
  sourcePath: string;
  backupDir: string;
  versionId: string;
  prefix: string;
  now?: () => string;
}): Promise<string> {
  const createdAt = options.now?.() ?? new Date().toISOString();
  const backupPath = path.join(
    options.backupDir,
    `${options.prefix}-${sanitizeFilePart(options.versionId)}-${formatTimestamp(createdAt)}.txt`
  );
  await fs.mkdir(options.backupDir, { recursive: true });
  try {
    await fs.copyFile(options.sourcePath, backupPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await fs.writeFile(backupPath, '', 'utf8');
  }
  return backupPath;
}

export async function collectDirectoryEntries(sourceDir: string, archivePrefix: string, entries: ZipArchiveEntry[]): Promise<{ fileCount: number; sizeBytes: number }> {
  let fileCount = 0;
  let sizeBytes = 0;
  const dirents = await fs.readdir(sourceDir, { withFileTypes: true });
  for (const dirent of dirents) {
    const sourcePath = path.join(sourceDir, dirent.name);
    const archiveName = path.posix.join(archivePrefix, dirent.name);
    if (dirent.isDirectory()) {
      const child = await collectDirectoryEntries(sourcePath, archiveName, entries);
      fileCount += child.fileCount;
      sizeBytes += child.sizeBytes;
    } else if (dirent.isFile()) {
      const child = await collectFileEntry(sourcePath, archiveName, entries);
      fileCount += child.fileCount;
      sizeBytes += child.sizeBytes;
    }
  }
  return { fileCount, sizeBytes };
}

export async function collectFileEntry(sourcePath: string, archiveName: string, entries: ZipArchiveEntry[]): Promise<{ fileCount: number; sizeBytes: number }> {
  const data = await fs.readFile(sourcePath);
  entries.push({ name: archiveName, data });
  return { fileCount: 1, sizeBytes: data.length };
}

async function summarizeDirectory(sourceDir: string): Promise<{ sizeBytes: number; modifiedAt: string }> {
  let sizeBytes = 0;
  let latest = 0;
  const dirents = await fs.readdir(sourceDir, { withFileTypes: true });
  for (const dirent of dirents) {
    const sourcePath = path.join(sourceDir, dirent.name);
    const stat = await fs.stat(sourcePath);
    latest = Math.max(latest, stat.mtimeMs);
    if (dirent.isDirectory()) {
      const child = await summarizeDirectory(sourcePath);
      sizeBytes += child.sizeBytes;
      latest = Math.max(latest, new Date(child.modifiedAt).getTime());
    } else if (dirent.isFile()) {
      sizeBytes += stat.size;
    }
  }
  return {
    sizeBytes,
    modifiedAt: new Date(latest || Date.now()).toISOString()
  };
}

async function summarizeFile(filePath: string): Promise<{ sizeBytes: number; modifiedAt: string }> {
  const stat = await fs.stat(filePath);
  return {
    sizeBytes: stat.size,
    modifiedAt: stat.mtime.toISOString()
  };
}

export function sanitizeFilePart(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'pack';
}

export function formatTimestamp(value: string): string {
  const date = new Date(value);
  const pad = (input: number) => String(input).padStart(2, '0');
  if (Number.isNaN(date.getTime())) return value.replace(/[^0-9A-Za-z]/g, '').slice(0, 15).padEnd(15, '0');
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}
