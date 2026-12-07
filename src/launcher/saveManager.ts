import fs from 'node:fs/promises';
import path from 'node:path';
import type { Entry } from '@zip.js/zip.js/index-native.js';
import { z } from 'zod';
import { getInstanceGameDirectory } from './instanceManager.js';
import {
  NBT_TAG,
  getNbtCompound,
  getNbtLongString,
  getNbtNumber,
  getNbtString,
  parseNbtBuffer,
  serializeNbtCompound
} from './nbtLite.js';
import {
  collectDirectoryFileSpecs,
  commitStagedDirectory,
  createRestoreStagingPath,
  extractZipFileEntry,
  pathExists,
  readZipEntryBuffer,
  resolveInside,
  withBackupZipEntries,
  writePlainStreamingZip,
  writeStreamingZip
} from './streamingBackupZip.js';

export type SaveInfo = {
  saveName: string;
  folderName: string;
  savePath: string;
  lastModified: string;
  sizeBytes: number;
  hasLevelDat: boolean;
  hasIcon: boolean;
  levelName?: string;
  gameType?: number;
  hardcore?: boolean;
  allowCommands?: boolean;
  raining?: boolean;
  thundering?: boolean;
  seed?: string;
  versionName?: string;
  iconDataUrl?: string;
};

export type SaveLevelDatPatch = {
  levelName?: string;
  gameType?: 0 | 1 | 2 | 3;
  allowCommands?: boolean;
  hardcore?: boolean;
  clearWeather?: boolean;
};

export type SaveBackupManifest = {
  backupType: 'minecraft-save';
  versionId: string;
  saveFolderName: string;
  createdAt: string;
  fileCount: number;
  sizeBytes: number;
};

export type SaveBackupResult = {
  backupPath: string;
  manifest: SaveBackupManifest;
};

export type RestoreSaveResult = {
  saveName: string;
  savePath: string;
};

export type MoveSaveToTrashResult = {
  saveName: string;
  trashPath: string;
};

export type AutoBackupSaveResult = {
  backedUp: boolean;
  saveName?: string;
  backupPath?: string;
  prunedCount: number;
};

const saveBackupManifestSchema = z.object({
  backupType: z.literal('minecraft-save'),
  versionId: z.string().min(1),
  saveFolderName: z.string().min(1),
  createdAt: z.string().min(1),
  fileCount: z.number().int().min(0),
  sizeBytes: z.number().int().min(0)
});

export async function listSaves(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
}): Promise<SaveInfo[]> {
  const savesDir = getSavesDir(options.minecraftRoot, options.versionId, options.gameDirectory);
  let dirents: Array<import('node:fs').Dirent>;
  try {
    dirents = await fs.readdir(savesDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }

  const saves: SaveInfo[] = [];
  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue;
    const savePath = path.join(savesDir, dirent.name);
    const [summary, hasLevelDat, hasIcon] = await Promise.all([
      summarizeDirectory(savePath),
      exists(path.join(savePath, 'level.dat')),
      exists(path.join(savePath, 'icon.png'))
    ]);
    const [levelMeta, iconDataUrl] = await Promise.all([
      hasLevelDat ? readLevelDatMetadata(path.join(savePath, 'level.dat')) : Promise.resolve(undefined),
      hasIcon ? readSaveIconDataUrl(path.join(savePath, 'icon.png')) : Promise.resolve(undefined)
    ]);
    saves.push({
      saveName: dirent.name,
      folderName: dirent.name,
      savePath,
      lastModified: summary.lastModified,
      sizeBytes: summary.sizeBytes,
      hasLevelDat,
      hasIcon,
      ...(levelMeta ?? {}),
      ...(iconDataUrl ? { iconDataUrl } : {})
    });
  }
  return saves.sort((a, b) => b.lastModified.localeCompare(a.lastModified));
}

export async function copySave(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  saveName: string;
  newSaveName: string;
}): Promise<RestoreSaveResult> {
  const savesDir = getSavesDir(options.minecraftRoot, options.versionId, options.gameDirectory);
  const saveName = validateSaveFolderName(options.saveName);
  const newSaveName = validateSaveFolderName(options.newSaveName);
  const sourcePath = path.join(savesDir, saveName);
  const targetPath = path.join(savesDir, newSaveName);
  await ensureDirectory(sourcePath, 'save');
  if (await exists(targetPath)) throw new Error(`Save already exists: ${newSaveName}`);
  await fs.cp(sourcePath, targetPath, {
    recursive: true,
    force: false,
    errorOnExist: true,
    filter: async (src) => {
      const stat = await fs.lstat(src).catch(() => null);
      return Boolean(stat && !stat.isSymbolicLink());
    }
  });
  return { saveName: newSaveName, savePath: targetPath };
}

export async function moveSaveToTrash(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  saveName: string;
  confirm: boolean;
  now?: () => string;
}): Promise<MoveSaveToTrashResult> {
  if (!options.confirm) throw new Error('Moving a save to trash requires explicit confirmation.');
  const versionPath = getInstanceGameDirectory(options.minecraftRoot, options.versionId, options.gameDirectory);
  const savesDir = path.join(versionPath, 'saves');
  const saveName = validateSaveFolderName(options.saveName);
  const sourcePath = path.join(savesDir, saveName);
  await ensureDirectory(sourcePath, 'save');
  const trashDir = path.join(versionPath, '.companion-trash', 'saves');
  await fs.mkdir(trashDir, { recursive: true });
  const trashPath = path.join(trashDir, `${sanitizeFilePart(saveName)}-${formatTimestamp(options.now?.() ?? new Date().toISOString())}`);
  if (await exists(trashPath)) throw new Error(`Trash target already exists: ${trashPath}`);
  await fs.rename(sourcePath, trashPath);
  return { saveName, trashPath };
}

export async function createSaveBackup(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  saveName: string;
  backupDir: string;
  now?: () => string;
}): Promise<SaveBackupResult> {
  const saveName = validateSaveFolderName(options.saveName);
  const sourcePath = path.join(getSavesDir(options.minecraftRoot, options.versionId, options.gameDirectory), saveName);
  await ensureDirectory(sourcePath, 'save');
  const createdAt = options.now?.() ?? new Date().toISOString();
  const timestamp = formatTimestamp(createdAt);
  const backupPath = path.join(options.backupDir, `save-${sanitizeFilePart(options.versionId)}-${sanitizeFilePart(saveName)}-${timestamp}.zip`);
  const summary = await collectDirectoryFileSpecs(sourcePath, 'save');
  const manifest: SaveBackupManifest = saveBackupManifestSchema.parse({
    backupType: 'minecraft-save',
    versionId: options.versionId,
    saveFolderName: saveName,
    createdAt,
    fileCount: summary.fileCount,
    sizeBytes: summary.sizeBytes
  });
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeStreamingZip(backupPath, manifestJson, summary.files);
  return { backupPath, manifest };
}

export async function autoBackupLatestSaveOnLaunch(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  backupDir: string;
  maxKeep?: number;
  now?: () => string;
}): Promise<AutoBackupSaveResult> {
  const saves = await listSaves({
    minecraftRoot: options.minecraftRoot,
    versionId: options.versionId,
    gameDirectory: options.gameDirectory
  });
  const latest = saves[0];
  if (!latest) return { backedUp: false, prunedCount: 0 };

  const createdAt = options.now?.() ?? new Date().toISOString();
  const timestamp = formatTimestamp(createdAt);
  const instanceKey = sanitizeFilePart(options.versionId);
  const prefix = `autosave-${instanceKey}-`;
  const backupPath = path.join(
    options.backupDir,
    `${prefix}${sanitizeFilePart(latest.folderName)}-${timestamp}.zip`
  );
  const summary = await collectDirectoryFileSpecs(latest.savePath, 'save');
  const manifest: SaveBackupManifest = saveBackupManifestSchema.parse({
    backupType: 'minecraft-save',
    versionId: options.versionId,
    saveFolderName: latest.folderName,
    createdAt,
    fileCount: summary.fileCount,
    sizeBytes: summary.sizeBytes
  });
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeStreamingZip(backupPath, manifestJson, summary.files);

  const maxKeep = Math.max(1, options.maxKeep ?? 5);
  let prunedCount = 0;
  try {
    const entries = await fs.readdir(options.backupDir, { withFileTypes: true });
    const matching = entries
      .filter((entry) => entry.isFile() && entry.name.startsWith(prefix) && entry.name.endsWith('.zip'))
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a));
    const toDelete = matching.slice(maxKeep);
    for (const name of toDelete) {
      await fs.rm(path.join(options.backupDir, name), { force: true }).catch(() => undefined);
      prunedCount += 1;
    }
  } catch {
    /* ignore pruning failures */
  }

  return {
    backedUp: true,
    saveName: latest.folderName,
    backupPath,
    prunedCount
  };
}

export async function restoreSaveBackup(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  backupPath: string;
  restoreSaveName?: string;
  overwrite?: boolean;
}): Promise<RestoreSaveResult> {
  return withBackupZipEntries(options.backupPath, async (entries) => {
    const manifest = await parseSaveBackupManifest(entries);
    validateSaveBackupEntries(entries);
    const saveName = validateSaveFolderName(options.restoreSaveName || manifest.saveFolderName);
    const targetPath = path.join(getSavesDir(options.minecraftRoot, options.versionId, options.gameDirectory), saveName);
    if (!options.overwrite && await pathExists(targetPath)) {
      throw new Error(`Save already exists: ${saveName}`);
    }
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    const stagingDir = createRestoreStagingPath(targetPath);
    try {
      await fs.mkdir(stagingDir, { recursive: true });
      for (const entry of entries) {
        if (entry.directory || entry.filename === 'manifest.json') continue;
        const relativeName = entry.filename.slice('save/'.length);
        if (!relativeName) continue;
        const filePath = resolveInside(stagingDir, relativeName);
        await extractZipFileEntry(entry, filePath);
      }
      await commitStagedDirectory({
        stagingDir,
        targetDir: targetPath,
        overwrite: Boolean(options.overwrite),
        alreadyExistsError: `Save already exists: ${saveName}`
      });
    } finally {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
    return { saveName, savePath: targetPath };
  });
}

/**
 * Imports any third-party Minecraft map/world ZIP (even when level.dat is nested inside a subfolder)
 * safely into the instance's `saves/` directory without overwriting existing worlds.
 */
export async function importWorldZip(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  zipPath: string;
  worldName?: string;
}): Promise<RestoreSaveResult> {
  return withBackupZipEntries(options.zipPath, async (entries) => {
    const levelEntry = entries.find((entry) => {
      if (entry.directory) return false;
      const clean = entry.filename.replace(/\\/g, '/').replace(/^\/+/, '');
      const lower = clean.toLowerCase();
      return lower === 'level.dat' || (lower.endsWith('/level.dat') && clean.split('/').length <= 3);
    });
    if (!levelEntry) {
      throw new Error('所选压缩包内未找到 level.dat，不是有效的 Minecraft 世界地图压缩包');
    }
    const cleanLevelPath = levelEntry.filename.replace(/\\/g, '/').replace(/^\/+/, '');
    const slashIdx = cleanLevelPath.lastIndexOf('/');
    const rootPrefix = slashIdx >= 0 ? cleanLevelPath.slice(0, slashIdx + 1) : '';
    const inferredFolder = slashIdx >= 0
      ? cleanLevelPath.slice(0, slashIdx).split('/').pop()
      : path.basename(options.zipPath, path.extname(options.zipPath));
    const rawCandidate = (options.worldName?.trim() || (inferredFolder && inferredFolder.toLowerCase() !== 'save' ? inferredFolder : '') || path.basename(options.zipPath, path.extname(options.zipPath)))
      .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '_')
      .trim() || 'ImportedWorld';

    const savesDir = getSavesDir(options.minecraftRoot, options.versionId, options.gameDirectory);
    await fs.mkdir(savesDir, { recursive: true });
    let finalName = validateSaveFolderName(rawCandidate);
    let targetPath = path.join(savesDir, finalName);
    let suffix = 2;
    while (await pathExists(targetPath)) {
      finalName = validateSaveFolderName(`${rawCandidate}-${suffix}`);
      targetPath = path.join(savesDir, finalName);
      suffix += 1;
    }

    const stagingDir = createRestoreStagingPath(targetPath);
    try {
      await fs.mkdir(stagingDir, { recursive: true });
      for (const entry of entries) {
        if (entry.directory) continue;
        const normalized = entry.filename.replace(/\\/g, '/').replace(/^\/+/, '');
        if (rootPrefix && !normalized.startsWith(rootPrefix)) continue;
        const relativeName = rootPrefix ? normalized.slice(rootPrefix.length) : normalized;
        if (!relativeName || relativeName.startsWith('__MACOSX/')) continue;
        const destFile = resolveInside(stagingDir, relativeName);
        await extractZipFileEntry(entry, destFile);
      }
      await commitStagedDirectory({
        stagingDir,
        targetDir: targetPath,
        overwrite: false,
        alreadyExistsError: `Save already exists: ${finalName}`
      });
    } finally {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
    return { saveName: finalName, savePath: targetPath };
  });
}

/**
 * Exports a world as a standard shareable `.zip` (`<saveName>/level.dat`, `<saveName>/region/...`)
 * that any Minecraft launcher or friend can directly drop into `saves/` or import.
 */
export async function exportWorldZip(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  saveName: string;
  outputPath: string;
}): Promise<{ outputPath: string; fileCount: number; sizeBytes: number }> {
  const saveName = validateSaveFolderName(options.saveName);
  const sourcePath = path.join(getSavesDir(options.minecraftRoot, options.versionId, options.gameDirectory), saveName);
  await ensureDirectory(sourcePath, 'save');
  const summary = await collectDirectoryFileSpecs(sourcePath, saveName);
  await writePlainStreamingZip(options.outputPath, summary.files);
  return {
    outputPath: options.outputPath,
    fileCount: summary.fileCount,
    sizeBytes: summary.sizeBytes
  };
}

export function getSavesDir(minecraftRoot: string, versionId: string, gameDirectory?: string): string {
  return path.join(getInstanceGameDirectory(minecraftRoot, versionId, gameDirectory), 'saves');
}

async function parseSaveBackupManifest(entries: readonly Entry[]): Promise<SaveBackupManifest> {
  const entry = entries.find((item) => item.filename === 'manifest.json');
  if (!entry) throw new Error('Save backup manifest.json is missing.');
  const raw = await readZipEntryBuffer(entry);
  return saveBackupManifestSchema.parse(JSON.parse(raw.toString('utf8')));
}

function validateSaveBackupEntries(entries: readonly Entry[]): void {
  for (const entry of entries) {
    if (entry.filename !== 'manifest.json' && !entry.filename.startsWith('save/')) {
      throw new Error(`Unsafe save backup entry: ${entry.filename}`);
    }
  }
}

const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

export function validateSaveFolderName(value: string): string {
  const trimmed = value.trim();
  if (
    !trimmed
    || trimmed.includes('\0')
    || trimmed.includes('/')
    || trimmed.includes('\\')
    || trimmed.includes(':')
    || trimmed === '.'
    || trimmed === '..'
    || /[. ]$/.test(trimmed)
    || WINDOWS_RESERVED_NAME_RE.test(trimmed)
  ) {
    throw new Error('saveName must be a valid folder name, not a path or reserved device name');
  }
  return trimmed;
}

async function summarizeDirectory(sourceDir: string): Promise<{ sizeBytes: number; lastModified: string }> {
  let sizeBytes = 0;
  let latest = 0;
  const dirents = await fs.readdir(sourceDir, { withFileTypes: true });
  for (const dirent of dirents) {
    if (dirent.isSymbolicLink()) continue;
    const sourcePath = path.join(sourceDir, dirent.name);
    const stat = await fs.lstat(sourcePath);
    if (stat.isSymbolicLink()) continue;
    latest = Math.max(latest, stat.mtimeMs);
    if (stat.isDirectory()) {
      const child = await summarizeDirectory(sourcePath);
      sizeBytes += child.sizeBytes;
      latest = Math.max(latest, new Date(child.lastModified).getTime());
    } else if (stat.isFile()) {
      sizeBytes += stat.size;
    }
  }
  return {
    sizeBytes,
    lastModified: new Date(latest || Date.now()).toISOString()
  };
}

async function ensureDirectory(dirPath: string, label: string): Promise<void> {
  const stat = await fs.stat(dirPath);
  if (!stat.isDirectory()) throw new Error(`${label} must be a directory`);
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function sanitizeFilePart(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'save';
}

function formatTimestamp(value: string): string {
  const date = new Date(value);
  const pad = (input: number) => String(input).padStart(2, '0');
  if (Number.isNaN(date.getTime())) return value.replace(/[^0-9A-Za-z]/g, '').slice(0, 15).padEnd(15, '0');
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

async function readSaveIconDataUrl(iconPath: string): Promise<string | undefined> {
  try {
    const stat = await fs.stat(iconPath);
    if (!stat.isFile() || stat.size > 512 * 1024) return undefined;
    const buf = await fs.readFile(iconPath);
    if (buf.length < 16 || !buf.subarray(0, 8).equals(PNG_MAGIC)) return undefined;
    return `data:image/png;base64,${buf.toString('base64')}`;
  } catch {
    return undefined;
  }
}

async function readLevelDatMetadata(levelDatPath: string): Promise<{
  levelName?: string;
  gameType?: number;
  hardcore?: boolean;
  allowCommands?: boolean;
  raining?: boolean;
  thundering?: boolean;
  seed?: string;
  versionName?: string;
} | undefined> {
  try {
    const raw = await fs.readFile(levelDatPath);
    const parsed = parseNbtBuffer(raw);
    const data = getNbtCompound(parsed.root, 'Data') ?? parsed.root;
    const levelName = getNbtString(data, 'LevelName')?.trim();
    const gameType = getNbtNumber(data, 'GameType');
    const hardcoreNum = getNbtNumber(data, 'hardcore');
    const allowCommandsNum = getNbtNumber(data, 'allowCommands');
    const rainingNum = getNbtNumber(data, 'raining');
    const thunderingNum = getNbtNumber(data, 'thundering');
    const worldGen = getNbtCompound(data, 'WorldGenSettings');
    const seed = getNbtLongString(worldGen, 'seed') ?? getNbtLongString(data, 'RandomSeed');
    const versionComp = getNbtCompound(data, 'Version');
    const versionName = getNbtString(versionComp, 'Name')?.trim();
    return {
      ...(levelName ? { levelName } : {}),
      ...(typeof gameType === 'number' ? { gameType } : {}),
      ...(typeof hardcoreNum === 'number' ? { hardcore: hardcoreNum === 1 } : {}),
      ...(typeof allowCommandsNum === 'number' ? { allowCommands: allowCommandsNum === 1 } : {}),
      ...(typeof rainingNum === 'number' ? { raining: rainingNum === 1 } : {}),
      ...(typeof thunderingNum === 'number' ? { thundering: thunderingNum === 1 } : {}),
      ...(seed ? { seed } : {}),
      ...(versionName ? { versionName } : {})
    };
  } catch {
    return undefined;
  }
}

export async function updateSaveLevelDat(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  saveName: string;
  patch: SaveLevelDatPatch;
}): Promise<{ backupPath: string; updated: NonNullable<Awaited<ReturnType<typeof readLevelDatMetadata>>> }> {
  const saveName = validateSaveFolderName(options.saveName);
  const savePath = path.join(getSavesDir(options.minecraftRoot, options.versionId, options.gameDirectory), saveName);
  const sessionLockPath = path.join(savePath, 'session.lock');
  if (await exists(sessionLockPath)) {
    // On Windows, an active Minecraft process holds an OS file lock on session.lock
    try {
      const fh = await fs.open(sessionLockPath, 'r+');
      try {
        const probe = Buffer.alloc(1);
        await fh.read(probe, 0, 1, 0);
      } finally {
        await fh.close();
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'EBUSY' || code === 'EACCES' || code === 'EPERM') {
        throw new Error('该世界存档正被运行中的 Minecraft 占用，请先退出世界再编辑规则');
      }
    }
  }

  const levelDatPath = path.join(savePath, 'level.dat');
  const raw = await fs.readFile(levelDatPath);
  const parsed = parseNbtBuffer(raw);
  const data = getNbtCompound(parsed.root, 'Data') ?? parsed.root;
  const playerComp = getNbtCompound(data, 'Player');

  if (typeof options.patch.levelName === 'string' && options.patch.levelName.trim()) {
    data.LevelName = { type: NBT_TAG.String, value: options.patch.levelName.trim().slice(0, 80) };
  }
  const hasNewGameType =
    options.patch.gameType === 0
    || options.patch.gameType === 1
    || options.patch.gameType === 2
    || options.patch.gameType === 3;
  if (hasNewGameType) {
    data.GameType = { type: NBT_TAG.Int, value: options.patch.gameType! };
    if (playerComp) {
      playerComp.playerGameType = { type: NBT_TAG.Int, value: options.patch.gameType! };
    }
  }
  if (typeof options.patch.allowCommands === 'boolean') {
    data.allowCommands = { type: NBT_TAG.Byte, value: options.patch.allowCommands ? 1 : 0 };
  }
  if (typeof options.patch.hardcore === 'boolean') {
    data.hardcore = { type: NBT_TAG.Byte, value: options.patch.hardcore ? 1 : 0 };
    // Rescuing a dead hardcore world: if player is stuck in Spectator (3), switch back to Survival (or chosen gameType)
    if (options.patch.hardcore === false && playerComp && !hasNewGameType) {
      const curPlayerMode = getNbtNumber(playerComp, 'playerGameType');
      if (curPlayerMode === 3) {
        playerComp.playerGameType = { type: NBT_TAG.Int, value: 0 };
      }
    }
  }
  if (options.patch.clearWeather) {
    data.raining = { type: NBT_TAG.Byte, value: 0 };
    data.thundering = { type: NBT_TAG.Byte, value: 0 };
    data.rainTime = { type: NBT_TAG.Int, value: 120_000 };
    data.thunderTime = { type: NBT_TAG.Int, value: 120_000 };
  }

  // Preserve the original pre-edit level.dat backup; never overwrite it on subsequent edits
  const backupPath = path.join(savePath, 'level.dat_craftdeck_bak');
  if (!(await exists(backupPath))) {
    await fs.writeFile(backupPath, raw);
  }

  const nextBuf = serializeNbtCompound(parsed.root, { name: parsed.name, gzip: true });
  const tmpPath = `${levelDatPath}.craftdeck-tmp-${Date.now()}`;
  try {
    await fs.writeFile(tmpPath, nextBuf);
    await fs.rename(tmpPath, levelDatPath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }

  const updated = (await readLevelDatMetadata(levelDatPath)) ?? {};
  return { backupPath, updated };
}
