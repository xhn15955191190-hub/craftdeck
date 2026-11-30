/**
 * Extract pinned Terracotta -pkg.tar.gz and verify the inner executable SHA-256.
 * Never executes the binary.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as tar from 'tar';
import { assertSha256Matches } from './terracottaDownloader.js';
import { MultiplayerError } from '../errors.js';
import type { TerracottaAssetIdentity } from '../downloadConfig.js';

export type ExtractTerracottaPackageOptions = {
  /** Path to the verified -pkg.tar.gz */
  packagePath: string;
  /** Directory that will hold the extracted executable (created if missing). */
  extractDir: string;
  pin: Pick<TerracottaAssetIdentity, 'executableName' | 'executableSha256'>;
  /** Injected for tests. */
  extractTarFn?: (archive: string, cwd: string) => Promise<void>;
  readFileFn?: (path: string) => Promise<Buffer>;
  mkdirFn?: (path: string, options?: { recursive?: boolean }) => Promise<string | undefined>;
  accessFn?: (path: string) => Promise<void>;
};

export type ExtractTerracottaPackageResult = {
  executablePath: string;
  executableSha256: string;
};

export async function extractTerracottaPackage(
  options: ExtractTerracottaPackageOptions
): Promise<ExtractTerracottaPackageResult> {
  const mkdirFn = options.mkdirFn ?? ((p: string, o?: { recursive?: boolean }) => fs.mkdir(p, o));
  const readFileFn = options.readFileFn ?? ((p: string) => fs.readFile(p));
  const accessFn = options.accessFn ?? ((p: string) => fs.access(p));
  const extractTarFn =
    options.extractTarFn ??
    (async (archive: string, cwd: string) => {
      await tar.x({ file: archive, cwd, gzip: true });
    });

  await mkdirFn(options.extractDir, { recursive: true });
  const executablePath = path.join(options.extractDir, options.pin.executableName);

  let needsExtract = true;
  try {
    await accessFn(executablePath);
    const existing = await readFileFn(executablePath);
    try {
      assertSha256Matches(existing, options.pin.executableSha256, options.pin.executableName);
      needsExtract = false;
    } catch (error) {
      if (!(error instanceof MultiplayerError) || error.code !== 'KERNEL_HASH_MISMATCH') {
        throw error;
      }
      needsExtract = true;
    }
  } catch {
    needsExtract = true;
  }

  if (needsExtract) {
    try {
      await extractTarFn(options.packagePath, options.extractDir);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new MultiplayerError('KERNEL_SPAWN_FAILED', `解压联机内核失败：${detail}`);
    }
  }

  let bytes: Buffer;
  try {
    bytes = await readFileFn(executablePath);
  } catch {
    throw new MultiplayerError(
      'KERNEL_SPAWN_FAILED',
      `解压后未找到可执行文件 ${options.pin.executableName}`
    );
  }

  const digest = assertSha256Matches(bytes, options.pin.executableSha256, options.pin.executableName);
  return { executablePath, executableSha256: digest };
}
