import fs from 'node:fs/promises';
import path from 'node:path';
import { getInstanceGameDirectory } from './instanceManager.js';

export type ScreenshotEntry = {
  fileName: string;
  filePath: string;
  sizeBytes: number;
  modifiedAt: string;
};

const ALLOWED_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const MAX_PREVIEW_BYTES = 18 * 1024 * 1024;

export function getScreenshotsDir(minecraftRoot: string, versionId: string, gameDirectory?: string): string {
  return path.join(getInstanceGameDirectory(minecraftRoot, versionId, gameDirectory), 'screenshots');
}

export function validateScreenshotFileName(fileName: string): string {
  const trimmed = fileName.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('/') || trimmed.includes('\\') || trimmed === '.' || trimmed === '..') {
    throw new Error('截图文件名无效');
  }
  const ext = path.extname(trimmed).toLowerCase();
  if (!ALLOWED_EXTS.has(ext)) {
    throw new Error('仅支持 PNG/JPG/WEBP 截图文件');
  }
  return trimmed;
}

export async function listScreenshots(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
}): Promise<ScreenshotEntry[]> {
  const dir = getScreenshotsDir(options.minecraftRoot, options.versionId, options.gameDirectory);
  let dirents: Array<import('node:fs').Dirent>;
  try {
    dirents = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const items: ScreenshotEntry[] = [];
  for (const dirent of dirents) {
    if (!dirent.isFile()) continue;
    if (!ALLOWED_EXTS.has(path.extname(dirent.name).toLowerCase())) continue;
    const filePath = path.join(dir, dirent.name);
    const stat = await fs.stat(filePath).catch(() => undefined);
    if (!stat?.isFile()) continue;
    items.push({
      fileName: dirent.name,
      filePath,
      sizeBytes: stat.size,
      modifiedAt: stat.mtime.toISOString()
    });
  }
  return items.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
}

export async function readScreenshotDataUrl(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  fileName: string;
}): Promise<{ fileName: string; dataUrl: string; sizeBytes: number }> {
  const fileName = validateScreenshotFileName(options.fileName);
  const filePath = path.join(getScreenshotsDir(options.minecraftRoot, options.versionId, options.gameDirectory), fileName);
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) throw new Error('截图文件不存在');
  if (stat.size > MAX_PREVIEW_BYTES) throw new Error('截图文件过大，请直接在资源管理器中查看');
  const buf = await fs.readFile(filePath);
  const ext = path.extname(fileName).toLowerCase();
  const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
  return {
    fileName,
    dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
    sizeBytes: stat.size
  };
}

export async function trashScreenshot(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  fileName: string;
}): Promise<{ fileName: string; trashPath: string }> {
  const fileName = validateScreenshotFileName(options.fileName);
  const gameDir = getInstanceGameDirectory(options.minecraftRoot, options.versionId, options.gameDirectory);
  const sourcePath = path.join(gameDir, 'screenshots', fileName);
  const stat = await fs.stat(sourcePath);
  if (!stat.isFile()) throw new Error('截图文件不存在');
  const trashDir = path.join(gameDir, '.companion-trash', 'screenshots');
  await fs.mkdir(trashDir, { recursive: true });
  const trashPath = path.join(trashDir, `${Date.now()}-${fileName}`);
  await fs.rename(sourcePath, trashPath);
  return { fileName, trashPath };
}
