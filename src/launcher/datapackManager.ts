import fs from 'node:fs/promises';
import path from 'node:path';
import { getInstanceGameDirectory } from './instanceManager.js';

export type DatapackEntry = {
  fileName: string;
  filePath: string;
  enabled: boolean;
  type: 'zip' | 'folder';
  sizeBytes: number;
  modifiedAt: string;
};

function validateName(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('/') || trimmed.includes('\\') || trimmed === '.' || trimmed === '..') {
    throw new Error(`${label} 无效`);
  }
  return trimmed;
}

export function getSaveDatapacksDir(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  saveName: string;
}): string {
  const saveName = validateName(options.saveName, '存档名');
  return path.join(getInstanceGameDirectory(options.minecraftRoot, options.versionId, options.gameDirectory), 'saves', saveName, 'datapacks');
}

export async function listSaveDatapacks(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  saveName: string;
}): Promise<DatapackEntry[]> {
  const dir = getSaveDatapacksDir(options);
  let dirents: Array<import('node:fs').Dirent>;
  try {
    dirents = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const items: DatapackEntry[] = [];
  for (const dirent of dirents) {
    const lower = dirent.name.toLowerCase();
    const isZip = dirent.isFile() && (lower.endsWith('.zip') || lower.endsWith('.zip.disabled'));
    const isDir = dirent.isDirectory();
    if (!isZip && !isDir) continue;
    const filePath = path.join(dir, dirent.name);
    const stat = await fs.stat(filePath).catch(() => undefined);
    if (!stat) continue;
    items.push({
      fileName: dirent.name,
      filePath,
      enabled: !lower.endsWith('.disabled'),
      type: isDir ? 'folder' : 'zip',
      sizeBytes: stat.size,
      modifiedAt: stat.mtime.toISOString()
    });
  }
  return items.sort((a, b) => a.fileName.toLowerCase().localeCompare(b.fileName.toLowerCase()));
}

export async function toggleSaveDatapack(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  saveName: string;
  fileName: string;
  enabled: boolean;
}): Promise<{ fromFileName: string; toFileName: string; enabled: boolean }> {
  const dir = getSaveDatapacksDir(options);
  const fileName = validateName(options.fileName, '数据包文件名');
  const fromPath = path.join(dir, fileName);
  const stat = await fs.stat(fromPath);
  if (!stat.isFile()) throw new Error('仅支持开关 .zip 格式的数据包');
  const isCurrentlyDisabled = fileName.toLowerCase().endsWith('.disabled');
  if (options.enabled && !isCurrentlyDisabled) return { fromFileName: fileName, toFileName: fileName, enabled: true };
  if (!options.enabled && isCurrentlyDisabled) return { fromFileName: fileName, toFileName: fileName, enabled: false };
  const toFileName = options.enabled ? fileName.slice(0, -'.disabled'.length) : `${fileName}.disabled`;
  await fs.rename(fromPath, path.join(dir, toFileName));
  return { fromFileName: fileName, toFileName, enabled: options.enabled };
}

export async function trashSaveDatapack(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  saveName: string;
  fileName: string;
}): Promise<{ fileName: string; trashPath: string }> {
  const dir = getSaveDatapacksDir(options);
  const fileName = validateName(options.fileName, '数据包文件名');
  const fromPath = path.join(dir, fileName);
  await fs.stat(fromPath);
  const gameDir = getInstanceGameDirectory(options.minecraftRoot, options.versionId, options.gameDirectory);
  const trashDir = path.join(gameDir, '.companion-trash', 'datapacks');
  await fs.mkdir(trashDir, { recursive: true });
  const trashPath = path.join(trashDir, `${Date.now()}-${fileName}`);
  await fs.rename(fromPath, trashPath);
  return { fileName, trashPath };
}
