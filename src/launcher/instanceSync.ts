import fs from 'node:fs/promises';
import path from 'node:path';

export type SyncCategory = 'options' | 'shaderpacks' | 'resourcepacks' | 'mods';

export type SyncInstanceResult = {
  copiedFiles: number;
  skippedFiles: number;
  categories: SyncCategory[];
};

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function copyDirectoryEntries(
  srcDir: string,
  dstDir: string,
  overwrite: boolean
): Promise<{ copied: number; skipped: number }> {
  let entries: Array<import('node:fs').Dirent>;
  try {
    entries = await fs.readdir(srcDir, { withFileTypes: true });
  } catch {
    return { copied: 0, skipped: 0 };
  }
  await fs.mkdir(dstDir, { recursive: true });
  let copied = 0;
  let skipped = 0;
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (!overwrite && await pathExists(dst)) {
      skipped += 1;
      continue;
    }
    if (entry.isDirectory()) {
      await fs.cp(src, dst, { recursive: true, force: overwrite });
      copied += 1;
    } else if (entry.isFile()) {
      await fs.copyFile(src, dst);
      copied += 1;
    }
  }
  return { copied, skipped };
}

/**
 * Sync selected user assets (options.txt + shader configs, shaderpacks, resourcepacks, or mods)
 * from one instance gameDir into another. Saves are NEVER touched.
 */
export async function syncInstanceAssets(options: {
  sourceGameDir: string;
  targetGameDir: string;
  categories: SyncCategory[];
  overwriteExisting?: boolean;
}): Promise<SyncInstanceResult> {
  const srcRoot = path.resolve(options.sourceGameDir);
  const dstRoot = path.resolve(options.targetGameDir);
  if (srcRoot.toLowerCase() === dstRoot.toLowerCase()) {
    throw new Error('来源实例与目标实例共用同一个游戏目录，无需同步');
  }
  await fs.mkdir(dstRoot, { recursive: true });
  let copiedFiles = 0;
  let skippedFiles = 0;
  const overwrite = Boolean(options.overwriteExisting);

  for (const category of options.categories) {
    if (category === 'options') {
      const configFiles = [
        'options.txt',
        'optionsof.txt',
        'optionsshaders.txt',
        path.join('config', 'iris.properties'),
        path.join('config', 'oculus.properties')
      ];
      for (const rel of configFiles) {
        const src = path.join(srcRoot, rel);
        if (!(await pathExists(src))) continue;
        const dst = path.join(dstRoot, rel);
        if (!overwrite && await pathExists(dst)) {
          skippedFiles += 1;
          continue;
        }
        await fs.mkdir(path.dirname(dst), { recursive: true });
        await fs.copyFile(src, dst);
        copiedFiles += 1;
      }
    } else {
      const res = await copyDirectoryEntries(path.join(srcRoot, category), path.join(dstRoot, category), overwrite);
      copiedFiles += res.copied;
      skippedFiles += res.skipped;
    }
  }

  return {
    copiedFiles,
    skippedFiles,
    categories: options.categories
  };
}

export async function saveGlobalOptionsTemplate(options: {
  gameDir: string;
  templatePath: string;
}): Promise<{ saved: boolean; templatePath: string; sizeBytes: number }> {
  const sourcePath = path.join(options.gameDir, 'options.txt');
  const stat = await fs.stat(sourcePath).catch(() => undefined);
  if (!stat?.isFile()) {
    throw new Error('当前实例尚未生成 options.txt，请先启动游戏调整设置后再保存为默认模板');
  }
  await fs.mkdir(path.dirname(options.templatePath), { recursive: true });
  await fs.copyFile(sourcePath, options.templatePath);
  return { saved: true, templatePath: options.templatePath, sizeBytes: stat.size };
}

export async function applyGlobalOptionsTemplate(options: {
  gameDir: string;
  templatePath: string;
  overwrite?: boolean;
}): Promise<{ applied: boolean; reason?: string }> {
  if (!(await pathExists(options.templatePath))) {
    return { applied: false, reason: '尚未保存全局默认设置模板' };
  }
  const destPath = path.join(options.gameDir, 'options.txt');
  if (!options.overwrite && await pathExists(destPath)) {
    return { applied: false, reason: '目标实例已存在 options.txt' };
  }
  await fs.mkdir(options.gameDir, { recursive: true });
  await fs.copyFile(options.templatePath, destPath);
  return { applied: true };
}

export async function readGlobalOptionsTemplateStatus(templatePath: string): Promise<{ exists: boolean; updatedAt?: string; sizeBytes?: number }> {
  const stat = await fs.stat(templatePath).catch(() => undefined);
  if (!stat?.isFile()) return { exists: false };
  return { exists: true, updatedAt: stat.mtime.toISOString(), sizeBytes: stat.size };
}
