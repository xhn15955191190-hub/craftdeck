import fs from 'node:fs/promises';
import path from 'node:path';
import type { ContentFile } from '../../desktop/launcherContentSchemas.js';
import { ContentError, hashContentFile } from './contentHttp.js';

export type ContentManualDownload = {
  fileName: string;
  relativePath: string;
  versionId: string;
  projectId: string;
  versionName: string;
  website: string;
  hashes: ContentFile['hashes'];
  size?: number;
};

export type ContentManualFile = {
  fileName: string;
  localPath: string;
};


export async function assertLocalJarIsZip(localPath: string, fileName: string): Promise<void> {
  const handle = await fs.open(localPath, 'r');
  try {
    const header = Buffer.alloc(4);
    const { bytesRead } = await handle.read(header, 0, 4, 0);
    const isZip = bytesRead >= 4
      && header[0] === 0x50
      && header[1] === 0x4b
      && (
        (header[2] === 0x03 && header[3] === 0x04)
        || (header[2] === 0x05 && header[3] === 0x06)
        || (header[2] === 0x07 && header[3] === 0x08)
      );
    if (!isZip) {
      throw new ContentError(
        'pack_mod_jar_invalid',
        `手动文件 ${fileName} 不是有效的 JAR（ZIP），请重新下载后再继续。`
      );
    }
  } finally {
    await handle.close();
  }
}

/**
 * Verify a user-supplied local file matches the declared size/hashes without copying.
 * Pack install calls this before starting the game installer so a bad jar never creates an instance.
 */
export async function assertLocalContentFile(options: {
  file: ContentFile;
  localPath: string;
  signal: AbortSignal;
}): Promise<void> {
  const { file, signal } = options;
  signal.throwIfAborted();
  const localPath = path.resolve(options.localPath);
  if (!path.isAbsolute(localPath) || /^[\\/]{2}/.test(localPath)) {
    throw new ContentError('content_manual_path_invalid', '请选择本机已下载的模组文件（绝对路径）。');
  }
  let stat;
  try {
    stat = await fs.lstat(localPath);
  } catch {
    throw new ContentError('content_manual_missing', `找不到已下载的文件：${file.name}`);
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new ContentError('content_manual_path_invalid', '请选择本机常规文件，不支持目录或链接。');
  }
  if (file.size !== undefined && Number.isSafeInteger(file.size) && stat.size !== file.size) {
    throw new ContentError('content_manual_size_mismatch', `文件大小与清单不一致：${file.name}`);
  }
  const hashes = Object.entries(file.hashes).filter(([algorithm, hash]) => {
    const length = { sha1: 40, sha512: 128, md5: 32 }[algorithm as 'sha1'];
    return typeof hash === 'string' && hash.length === length && /^[a-f\d]+$/i.test(hash);
  });
  if (!hashes.length) {
    throw new ContentError('content_hash_missing', '资源服务没有提供可验证的文件哈希，无法核对手动下载的文件。');
  }
  for (const [algorithm, expected] of hashes) {
    const actual = await hashContentFile(localPath, algorithm as 'sha1' | 'sha512' | 'md5');
    if (actual.toLowerCase() !== expected!.toLowerCase()) {
      throw new ContentError('content_manual_hash_mismatch', `文件校验失败，请确认下载的是「${file.name}」且完整无损。`);
    }
  }
  if (/\.jar$/i.test(file.name) || /\.jar$/i.test(path.basename(localPath))) {
    await assertLocalJarIsZip(localPath, file.name);
  }
}

/**
 * Copy a user-supplied local file into the staging target and verify hashes.
 * Used when authors disable third-party CDN distribution.
 */
export async function stageLocalContentFile(options: {
  file: ContentFile;
  localPath: string;
  target: string;
  signal: AbortSignal;
}): Promise<void> {
  await assertLocalContentFile({ file: options.file, localPath: options.localPath, signal: options.signal });
  const localPath = path.resolve(options.localPath);
  const hashes = Object.entries(options.file.hashes).filter(([algorithm, hash]) => {
    const length = { sha1: 40, sha512: 128, md5: 32 }[algorithm as 'sha1'];
    return typeof hash === 'string' && hash.length === length && /^[a-f\d]+$/i.test(hash);
  });
  await fs.mkdir(path.dirname(options.target), { recursive: true });
  await fs.copyFile(localPath, options.target);
  // Re-hash staged copy so a TOCTOU replace between verify and copy cannot slip through.
  for (const [algorithm, expected] of hashes) {
    const actual = await hashContentFile(options.target, algorithm as 'sha1' | 'sha512' | 'md5');
    if (actual.toLowerCase() !== expected!.toLowerCase()) {
      await fs.rm(options.target, { force: true }).catch(() => undefined);
      throw new ContentError('content_manual_hash_mismatch', `暂存文件校验失败：${options.file.name}`);
    }
  }
}

export function findManualFile(manualFiles: ContentManualFile[] | undefined, fileName: string): ContentManualFile | undefined {
  if (!manualFiles?.length) return undefined;
  const needle = fileName.toLowerCase();
  return manualFiles.find(item => item.fileName.toLowerCase() === needle
    || path.basename(item.localPath).toLowerCase() === needle);
}

export function formatManualDownloadGuide(items: ContentManualDownload[]): string {
  if (!items.length) return '';
  return items.map((item, index) => {
    const link = item.website || '（无下载页链接，请到项目页面获取）';
    return `${index + 1}. ${item.versionName}（${item.fileName}）\n   下载页：${link}`;
  }).join('\n');
}
