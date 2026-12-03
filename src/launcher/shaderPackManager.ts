import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { writeZipArchive, type ZipArchiveEntry } from '../desktop/backupService.js';
import { getInstanceGameDirectory } from './instanceManager.js';
import {
  backupOptionsFile,
  collectDirectoryEntries,
  collectFileEntry,
  formatTimestamp,
  sanitizeFilePart,
  validatePackFileName
} from './resourcePackManager.js';

export type ShaderPackInfo = {
  fileName: string;
  filePath: string;
  type: 'zip' | 'folder';
  sizeBytes: number;
  modifiedAt: string;
  enabled: boolean;
};

export type ShaderToggleResult = {
  shaderFileName: string;
  enabled: boolean;
  selectedShader: string;
  backupPath: string;
  optionsPath: string;
};

export type ShaderPackBackupManifest = {
  backupType: 'shader-pack';
  versionId: string;
  shaderFileName: string;
  shaderType: 'zip' | 'folder';
  createdAt: string;
  fileCount: number;
  sizeBytes: number;
};

export type ShaderPackBackupResult = {
  backupPath: string;
  manifest: ShaderPackBackupManifest;
};

const shaderPackBackupManifestSchema = z.object({
  backupType: z.literal('shader-pack'),
  versionId: z.string().min(1),
  shaderFileName: z.string().min(1),
  shaderType: z.enum(['zip', 'folder']),
  createdAt: z.string().min(1),
  fileCount: z.number().int().min(0),
  sizeBytes: z.number().int().min(0)
});

export async function listShaderPacks(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
}): Promise<ShaderPackInfo[]> {
  const gameDirectory = getInstanceGameDirectory(options.minecraftRoot, options.versionId, options.gameDirectory);
  const shaderpacksDir = getShaderpacksDir(options.minecraftRoot, options.versionId, options.gameDirectory);
  const configTarget = await resolveShaderConfigTarget(gameDirectory);
  const selectedShader = configTarget ? await readSelectedShader(configTarget) : '';
  let dirents: Array<import('node:fs').Dirent>;
  try {
    dirents = await fs.readdir(shaderpacksDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const packs: ShaderPackInfo[] = [];
  for (const dirent of dirents) {
    if (!dirent.isDirectory() && !(dirent.isFile() && dirent.name.toLowerCase().endsWith('.zip'))) continue;
    const filePath = path.join(shaderpacksDir, dirent.name);
    const stat = await fs.stat(filePath);
    packs.push({
      fileName: dirent.name,
      filePath,
      type: dirent.isDirectory() ? 'folder' : 'zip',
      sizeBytes: dirent.isDirectory() ? await directorySize(filePath) : stat.size,
      modifiedAt: stat.mtime.toISOString(),
      enabled: selectedShader === dirent.name
    });
  }
  return packs.sort((a, b) => a.fileName.toLowerCase().localeCompare(b.fileName.toLowerCase()));
}

export async function setShaderPackEnabled(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  shaderFileName: string;
  enabled: boolean;
  backupDir: string;
  now?: () => string;
}): Promise<ShaderToggleResult> {
  const shaderFileName = validatePackFileName(options.shaderFileName);
  const shaderPath = path.join(getShaderpacksDir(options.minecraftRoot, options.versionId, options.gameDirectory), shaderFileName);
  await assertPackExists(shaderPath);
  const gameDirectory = getInstanceGameDirectory(options.minecraftRoot, options.versionId, options.gameDirectory);
  let target = await resolveShaderConfigTarget(gameDirectory);
  let original = '';
  if (target) {
    original = await fs.readFile(target.path, 'utf8');
  } else {
    target = await detectInstalledShaderLoader(gameDirectory);
    if (!target) {
      throw new Error('当前实例尚未安装光影加载器（如 Iris / Oculus / OptiFine），请先在「下载 → 光影」一键安装光影前置后再启用光影。');
    }
    await fs.mkdir(path.dirname(target.path), { recursive: true });
  }
  const selectedShader = options.enabled ? shaderFileName : (target.kind === 'optifine' ? 'OFF' : '');
  const nextText = target.kind === 'optifine'
    ? replaceShaderProperty(original, 'shaderPack', selectedShader)
    : replaceShaderProperty(
      replaceShaderProperty(original, 'shaderPack', selectedShader),
      'enableShaders',
      options.enabled ? 'true' : 'false'
    );
  const backupPath = await backupOptionsFile({
    sourcePath: target.path,
    backupDir: options.backupDir,
    versionId: options.versionId,
    prefix: 'options-shaders',
    now: options.now
  });
  await fs.writeFile(target.path, nextText, 'utf8');
  return {
    shaderFileName,
    enabled: options.enabled,
    selectedShader,
    backupPath,
    optionsPath: target.path
  };
}

export async function backupShaderPack(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  shaderFileName: string;
  backupDir: string;
  now?: () => string;
}): Promise<ShaderPackBackupResult> {
  const shaderFileName = validatePackFileName(options.shaderFileName);
  const sourcePath = path.join(getShaderpacksDir(options.minecraftRoot, options.versionId, options.gameDirectory), shaderFileName);
  const stat = await fs.stat(sourcePath);
  if (!stat.isDirectory() && !stat.isFile()) throw new Error('shader pack must be a file or directory');
  const shaderType = stat.isDirectory() ? 'folder' : 'zip';
  const createdAt = options.now?.() ?? new Date().toISOString();
  const backupPath = path.join(
    options.backupDir,
    `shaderpack-${sanitizeFilePart(options.versionId)}-${sanitizeFilePart(shaderFileName)}-${formatTimestamp(createdAt)}.zip`
  );
  const entries: ZipArchiveEntry[] = [];
  const summary = shaderType === 'folder'
    ? await collectDirectoryEntries(sourcePath, 'shaderpack', entries)
    : await collectFileEntry(sourcePath, `shaderpack/${shaderFileName}`, entries);
  const manifest: ShaderPackBackupManifest = {
    backupType: 'shader-pack',
    versionId: options.versionId,
    shaderFileName,
    shaderType,
    createdAt,
    fileCount: summary.fileCount,
    sizeBytes: summary.sizeBytes
  };
  entries.unshift({
    name: 'manifest.json',
    data: Buffer.from(`${JSON.stringify(shaderPackBackupManifestSchema.parse(manifest), null, 2)}\n`, 'utf8')
  });
  await fs.mkdir(options.backupDir, { recursive: true });
  await writeZipArchive(backupPath, entries);
  return { backupPath, manifest };
}

export function getShaderpacksDir(minecraftRoot: string, versionId: string, gameDirectory?: string): string {
  return path.join(getInstanceGameDirectory(minecraftRoot, versionId, gameDirectory), 'shaderpacks');
}

type ShaderConfigTarget = {
  kind: 'iris' | 'optifine';
  path: string;
};

async function resolveShaderConfigTarget(gameDirectory: string): Promise<ShaderConfigTarget | undefined> {
  const candidates: ShaderConfigTarget[] = [
    { kind: 'iris', path: path.join(gameDirectory, 'config', 'iris.properties') },
    { kind: 'iris', path: path.join(gameDirectory, 'config', 'oculus.properties') },
    { kind: 'optifine', path: path.join(gameDirectory, 'optionsshaders.txt') }
  ];
  for (const candidate of candidates) {
    try {
      if ((await fs.stat(candidate.path)).isFile()) return candidate;
    } catch {
      // Try next shader configuration candidate.
    }
  }
  return undefined;
}

/**
 * When a player has already installed Iris / Oculus / OptiFine in `mods/`
 * but hasn't launched Minecraft yet (so `iris.properties` doesn't exist yet),
 * detect the loader jar and synthesize the right config path so toggling a shader works immediately.
 */
async function detectInstalledShaderLoader(gameDirectory: string): Promise<ShaderConfigTarget | undefined> {
  let dirents: Array<import('node:fs').Dirent>;
  try {
    dirents = await fs.readdir(path.join(gameDirectory, 'mods'), { withFileTypes: true });
  } catch {
    return undefined;
  }
  const jarNames = dirents
    .filter((d) => d.isFile() && d.name.toLowerCase().endsWith('.jar'))
    .map((d) => d.name.toLowerCase());
  if (jarNames.some((n) => /(^|[^a-z])iris([^a-z]|$)|^iris/.test(n))) {
    return { kind: 'iris', path: path.join(gameDirectory, 'config', 'iris.properties') };
  }
  if (jarNames.some((n) => /(^|[^a-z])oculus([^a-z]|$)|^oculus/.test(n))) {
    return { kind: 'iris', path: path.join(gameDirectory, 'config', 'oculus.properties') };
  }
  if (jarNames.some((n) => n.includes('optifine'))) {
    return { kind: 'optifine', path: path.join(gameDirectory, 'optionsshaders.txt') };
  }
  return undefined;
}

async function readSelectedShader(target: ShaderConfigTarget): Promise<string> {
  try {
    const text = await fs.readFile(target.path, 'utf8');
    if (target.kind === 'iris') {
      const enabledMatch = text.match(/^enableShaders=(.*)$/m);
      if (enabledMatch && enabledMatch[1].trim().toLowerCase() === 'false') return '';
    }
    const match = text.match(/^shaderPack=(.*)$/m);
    const value = match ? match[1].trim() : '';
    return value === 'OFF' ? '' : value;
  } catch {
    return '';
  }
}

function replaceShaderProperty(text: string, key: string, value: string): string {
  const line = `${key}=${value}`;
  const regex = new RegExp(`^${key}=.*$`, 'm');
  if (regex.test(text)) return text.replace(regex, line);
  if (!text) return `${line}\n`;
  return text.endsWith('\n') ? `${text}${line}\n` : `${text}\n${line}\n`;
}

async function assertPackExists(packPath: string): Promise<void> {
  const stat = await fs.stat(packPath);
  if (!stat.isDirectory() && !stat.isFile()) throw new Error('shader pack must be a file or directory');
}

async function directorySize(sourceDir: string): Promise<number> {
  let size = 0;
  const dirents = await fs.readdir(sourceDir, { withFileTypes: true });
  for (const dirent of dirents) {
    const sourcePath = path.join(sourceDir, dirent.name);
    const stat = await fs.stat(sourcePath);
    if (dirent.isDirectory()) size += await directorySize(sourcePath);
    else if (dirent.isFile()) size += stat.size;
  }
  return size;
}
