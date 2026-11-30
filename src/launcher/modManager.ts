import fs from 'node:fs/promises';
import path from 'node:path';
import { getInstanceGameDirectory } from './instanceManager.js';
import { readModJarMetadata, type ModJarMetadata } from './modMetadata.js';

export type InstanceModInfo = {
  fileName: string;
  filePath: string;
  enabled: boolean;
  guessedName: string;
  guessedVersion: string;
  sizeBytes: number;
  modifiedAt: string;
  /** Real identity read from the jar itself; absent when the jar has none. */
  metadata?: ModJarMetadata;
};

export type DuplicateModGroup = {
  normalizedName: string;
  files: string[];
};

export type ToggleModResult = {
  action: 'enable_mod' | 'disable_mod';
  fromFileName: string;
  toFileName: string;
  undoLogPath: string;
};

export async function listInstanceMods(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
}): Promise<InstanceModInfo[]> {
  const modsDir = getModsDir(options.minecraftRoot, options.versionId, options.gameDirectory);
  let dirents: Array<import('node:fs').Dirent>;
  try {
    dirents = await fs.readdir(modsDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }

  const mods: InstanceModInfo[] = [];
  const mtimeMsByFile = new Map<string, number>();
  for (const dirent of dirents) {
    if (!dirent.isFile()) continue;
    if (!dirent.name.endsWith('.jar') && !dirent.name.endsWith('.jar.disabled')) continue;
    const filePath = path.join(modsDir, dirent.name);
    const stat = await fs.stat(filePath);
    const guess = guessModNameAndVersion(dirent.name);
    mtimeMsByFile.set(dirent.name, stat.mtimeMs);
    mods.push({
      fileName: dirent.name,
      filePath,
      enabled: dirent.name.endsWith('.jar'),
      guessedName: guess.name,
      guessedVersion: guess.version,
      sizeBytes: stat.size,
      modifiedAt: stat.mtime.toISOString()
    });
  }
  // Real identities come from a small on-disk cache keyed by file name +
  // size + mtime, so reopening a 400-mod pack does not re-open every jar.
  // Misses are read in small batches: serial zip opens would make the
  // instance page feel stuck. A jar whose metadata cannot be read simply
  // keeps its file-name guess, and that negative result is cached too.
  const gameDir = getInstanceGameDirectory(options.minecraftRoot, options.versionId, options.gameDirectory);
  const cachePath = path.join(gameDir, '.companion', 'mod-metadata-cache.json');
  const cache = await loadModMetadataCache(cachePath);
  const misses: InstanceModInfo[] = [];
  for (const mod of mods) {
    const entry = cache[mod.fileName];
    if (entry && entry.sizeBytes === mod.sizeBytes && Math.abs(entry.mtimeMs - (mtimeMsByFile.get(mod.fileName) ?? -1)) < 1) {
      if (entry.metadata) mod.metadata = entry.metadata;
    } else misses.push(mod);
  }
  for (let index = 0; index < misses.length; index += 8) {
    await Promise.all(misses.slice(index, index + 8).map(async (mod) => {
      mod.metadata = await readModJarMetadata(mod.filePath).catch(() => undefined);
    }));
  }
  if (misses.length || Object.keys(cache).length !== mods.length) {
    const next: Record<string, ModMetadataCacheEntry> = {};
    for (const mod of mods) {
      next[mod.fileName] = {
        sizeBytes: mod.sizeBytes,
        mtimeMs: mtimeMsByFile.get(mod.fileName) ?? 0,
        metadata: mod.metadata ?? null
      };
    }
    await saveModMetadataCache(cachePath, next);
  }
  return mods.sort((a, b) => a.fileName.localeCompare(b.fileName));
}

type ModMetadataCacheEntry = { sizeBytes: number; mtimeMs: number; metadata: ModJarMetadata | null };

async function loadModMetadataCache(cachePath: string): Promise<Record<string, ModMetadataCacheEntry>> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(cachePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const cache: Record<string, ModMetadataCacheEntry> = {};
    for (const [fileName, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const entry = value as { sizeBytes?: unknown; mtimeMs?: unknown; metadata?: unknown };
      if (typeof entry.sizeBytes !== 'number' || typeof entry.mtimeMs !== 'number') continue;
      const metadata = entry.metadata && typeof entry.metadata === 'object'
        && Array.isArray((entry.metadata as ModJarMetadata).mods)
        ? entry.metadata as ModJarMetadata : null;
      cache[fileName] = { sizeBytes: entry.sizeBytes, mtimeMs: entry.mtimeMs, metadata };
    }
    return cache;
  } catch {
    return {};
  }
}

async function saveModMetadataCache(cachePath: string, cache: Record<string, ModMetadataCacheEntry>): Promise<void> {
  try {
    await fs.mkdir(path.dirname(cachePath), { recursive: true });
    await fs.writeFile(cachePath, `${JSON.stringify(cache)}\n`, 'utf8');
  } catch {
    // The cache is an optimization only; a failed write must not fail listing.
  }
}

export async function setModEnabled(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  fileName: string;
  enabled: boolean;
  now?: () => string;
}): Promise<ToggleModResult> {
  const modsDir = getModsDir(options.minecraftRoot, options.versionId, options.gameDirectory);
  const fileName = validateModFileName(options.fileName);
  const fromPath = path.join(modsDir, fileName);
  const toFileName = options.enabled
    ? fileName.replace(/\.jar\.disabled$/i, '.jar')
    : fileName.endsWith('.jar.disabled')
      ? fileName
      : `${fileName}.disabled`;
  if (fileName === toFileName) {
    return {
      action: options.enabled ? 'enable_mod' : 'disable_mod',
      fromFileName: fileName,
      toFileName,
      undoLogPath: await appendUndo(options.minecraftRoot, options.versionId, options.gameDirectory, {
        action: options.enabled ? 'enable_mod' : 'disable_mod',
        fromFileName: fileName,
        toFileName,
        skipped: true,
        createdAt: options.now?.() ?? new Date().toISOString()
      })
    };
  }
  if (options.enabled && !fileName.endsWith('.jar.disabled')) {
    throw new Error('Only .jar.disabled files can be enabled');
  }
  if (!options.enabled && !fileName.endsWith('.jar')) {
    throw new Error('Only .jar files can be disabled');
  }
  const toPath = path.join(modsDir, validateModFileName(toFileName));
  await fs.stat(fromPath);
  if (await exists(toPath)) throw new Error(`Target mod file already exists: ${toFileName}`);
  await fs.rename(fromPath, toPath);
  const action = options.enabled ? 'enable_mod' : 'disable_mod';
  const undoLogPath = await appendUndo(options.minecraftRoot, options.versionId, options.gameDirectory, {
    action,
    fromFileName: fileName,
    toFileName,
    createdAt: options.now?.() ?? new Date().toISOString()
  });
  return {
    action,
    fromFileName: fileName,
    toFileName,
    undoLogPath
  };
}

export function detectDuplicateMods(mods: InstanceModInfo[]): DuplicateModGroup[] {
  const groups = new Map<string, Set<string>>();
  const add = (key: string, fileName: string) => {
    const group = groups.get(key) ?? new Set<string>();
    group.add(fileName);
    groups.set(key, group);
  };
  for (const mod of mods) {
    // Prefer the real mod ids when the jar declares them: two files of the
    // same mod (for example an enabled jar and its disabled copy, or two
    // versions) are a genuine conflict, while unrelated mods that merely
    // share a guessed file-name prefix are not. A jar may declare SEVERAL
    // mod ids (review round 3, R3-2): it conflicts on ANY shared id, so
    // index every distinct declared id, not just the first.
    const declaredIds = [...new Set((mod.metadata?.mods ?? []).map(entry => entry.modId).filter(Boolean))];
    if (declaredIds.length) {
      for (const modId of declaredIds) add(`id:${modId}`, mod.fileName);
    } else {
      add(normalizeModIdentity(mod.fileName), mod.fileName);
    }
  }
  return [...groups.entries()]
    .filter(([, files]) => files.size > 1)
    .map(([normalizedName, files]) => ({ normalizedName, files: [...files].sort() }))
    .sort((a, b) => a.normalizedName.localeCompare(b.normalizedName));
}

export type TrashModResult = {
  action: 'trash_mod';
  fromFileName: string;
  trashFileName: string;
  undoLogPath: string;
};

export type RestoreModResult = {
  action: 'restore_mod';
  trashFileName: string;
  toFileName: string;
  undoLogPath: string;
};

/**
 * Moves a mod jar into the instance's .companion/mod-trash folder instead of
 * deleting it outright, so a mistaken removal is always recoverable. The move
 * is recorded in the same undo log as enable/disable operations.
 */
export async function trashInstanceMod(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  fileName: string;
  now?: () => string;
}): Promise<TrashModResult> {
  const modsDir = getModsDir(options.minecraftRoot, options.versionId, options.gameDirectory);
  const fileName = validateModFileName(options.fileName);
  const fromPath = path.join(modsDir, fileName);
  await fs.stat(fromPath);
  const stamp = (options.now?.() ?? new Date().toISOString()).replace(/[:.]/g, '-');
  const trashDir = path.join(getInstanceGameDirectory(options.minecraftRoot, options.versionId, options.gameDirectory), '.companion', 'mod-trash');
  await fs.mkdir(trashDir, { recursive: true });
  let trashFileName = `${stamp}__${fileName}`;
  for (let attempt = 1; await exists(path.join(trashDir, trashFileName)); attempt++) {
    trashFileName = `${stamp}__${attempt}__${fileName}`;
  }
  await fs.rename(fromPath, path.join(trashDir, trashFileName));
  const undoLogPath = await appendUndo(options.minecraftRoot, options.versionId, options.gameDirectory, {
    action: 'trash_mod',
    fromFileName: fileName,
    trashFileName,
    createdAt: options.now?.() ?? new Date().toISOString()
  });
  return { action: 'trash_mod', fromFileName: fileName, trashFileName, undoLogPath };
}

export type TrashedModInfo = {
  trashFileName: string;
  originalFileName: string;
  trashedAt: string;
};

/** Lists mods previously moved to the instance's mod trash, newest first. */
export async function listTrashedInstanceMods(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
}): Promise<TrashedModInfo[]> {
  const trashDir = path.join(getInstanceGameDirectory(options.minecraftRoot, options.versionId, options.gameDirectory), '.companion', 'mod-trash');
  let dirents: Array<import('node:fs').Dirent>;
  try {
    dirents = await fs.readdir(trashDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const trashed: TrashedModInfo[] = [];
  for (const dirent of dirents) {
    if (!dirent.isFile()) continue;
    const match = /^(\d{4}-\d{2}-\d{2}T[\d-]+Z)__(?:\d+__)?(.+\.jar(?:\.disabled)?)$/i.exec(dirent.name);
    if (!match) continue;
    trashed.push({
      trashFileName: dirent.name,
      originalFileName: match[2]!,
      trashedAt: match[1]!.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, 'T$1:$2:$3.$4Z')
    });
  }
  return trashed.sort((a, b) => b.trashFileName.localeCompare(a.trashFileName));
}

/** Moves a previously trashed mod jar back into the mods folder. */
export async function restoreInstanceMod(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  trashFileName: string;
  fileName: string;
  now?: () => string;
}): Promise<RestoreModResult> {
  const modsDir = getModsDir(options.minecraftRoot, options.versionId, options.gameDirectory);
  const recordedName = options.trashFileName;
  if (!recordedName || recordedName.includes('/') || recordedName.includes('\\') || recordedName.includes('\0')) {
    throw new Error('trash fileName must be a file name, not a path');
  }
  const fileName = validateModFileName(options.fileName);
  const trashDir = path.join(getInstanceGameDirectory(options.minecraftRoot, options.versionId, options.gameDirectory), '.companion', 'mod-trash');
  const fromPath = path.join(trashDir, recordedName);
  await fs.stat(fromPath);
  const toPath = path.join(modsDir, fileName);
  if (await exists(toPath)) throw new Error(`Target mod file already exists: ${fileName}`);
  await fs.mkdir(modsDir, { recursive: true });
  await fs.rename(fromPath, toPath);
  const undoLogPath = await appendUndo(options.minecraftRoot, options.versionId, options.gameDirectory, {
    action: 'restore_mod',
    trashFileName: recordedName,
    toFileName: fileName,
    createdAt: options.now?.() ?? new Date().toISOString()
  });
  return { action: 'restore_mod', trashFileName: recordedName, toFileName: fileName, undoLogPath };
}

function getModsDir(minecraftRoot: string, versionId: string, gameDirectory?: string): string {
  return path.join(getInstanceGameDirectory(minecraftRoot, versionId, gameDirectory), 'mods');
}

function validateModFileName(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('/') || trimmed.includes('\\')) {
    throw new Error('mod fileName must be a file name, not a path');
  }
  if (!trimmed.endsWith('.jar') && !trimmed.endsWith('.jar.disabled')) {
    throw new Error('mod fileName must end with .jar or .jar.disabled');
  }
  return trimmed;
}

function guessModNameAndVersion(fileName: string): { name: string; version: string } {
  const base = fileName.replace(/\.jar(?:\.disabled)?$/i, '');
  const match = base.match(/^(.*?)[-_ ]v?(\d+(?:\.\d+)+(?:[-+._A-Za-z0-9]*)?)$/);
  if (!match) {
    return { name: normalizeWords(base), version: '' };
  }
  return {
    name: normalizeWords(match[1] || base),
    version: match[2] || ''
  };
}

function normalizeModIdentity(fileName: string): string {
  const guess = guessModNameAndVersion(fileName);
  return guess.name || normalizeWords(fileName.replace(/\.jar(?:\.disabled)?$/i, ''));
}

function normalizeWords(value: string): string {
  return value
    .replace(/\.jar(?:\.disabled)?$/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

async function appendUndo(minecraftRoot: string, versionId: string, gameDirectory: string | undefined, record: Record<string, unknown>): Promise<string> {
  const companionDir = path.join(getInstanceGameDirectory(minecraftRoot, versionId, gameDirectory), '.companion');
  await fs.mkdir(companionDir, { recursive: true });
  const undoLogPath = path.join(companionDir, 'mod-undo.jsonl');
  await fs.appendFile(undoLogPath, `${JSON.stringify(record)}\n`, 'utf8');
  return undoLogPath;
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}
