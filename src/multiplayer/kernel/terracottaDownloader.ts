/**
 * On-demand download + SHA-256 verify for Terracotta platform package.
 * Tries sources in TERRACOTTA_DOWNLOAD_ORDER; mismatch → discard and try next.
 * Does not run the binary. All sources failing → Chinese KERNEL_DOWNLOAD_FAILED.
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { resolveHostPlatformPin, type TerracottaAssetIdentity } from '../downloadConfig.js';
import {
  TERRACOTTA_DOWNLOAD_ORDER,
  type TerracottaDownloadSourceId
} from '../downloadSources.js';
import { MultiplayerError } from '../errors.js';

export type DownloadTerracottaOptions = {
  cacheDir: string;
  pin?: TerracottaAssetIdentity | null;
  /** Absolute URL override; when set, only this URL is tried (tests / ops). */
  assetUrl?: string;
  fetchImpl?: typeof fetch;
  /** When true, skip network if cached file hash matches. */
  allowCache?: boolean;
  attemptTimeoutMs?: number;
  signal?: AbortSignal;
};

export type DownloadTerracottaResult = {
  filePath: string;
  sha256: string;
  fromCache: boolean;
  mirrorId: TerracottaDownloadSourceId | 'override' | 'cache';
};

/** Pure check: returns digest or throws KERNEL_HASH_MISMATCH (does not delete/execute). */
export function assertSha256Matches(
  data: Buffer | Uint8Array,
  expectedSha256: string,
  label = '陶瓦联机内核'
): string {
  const digest = sha256Hex(data);
  if (digest.toLowerCase() !== expectedSha256.toLowerCase()) {
    throw new MultiplayerError(
      'KERNEL_HASH_MISMATCH',
      `${label} SHA-256 不匹配（期望 ${expectedSha256.slice(0, 12)}…，实际 ${digest.slice(0, 12)}…），已拒绝执行`
    );
  }
  return digest;
}

export async function downloadTerracottaBinary(
  options: DownloadTerracottaOptions
): Promise<DownloadTerracottaResult> {
  const pin = options.pin === undefined ? resolveHostPlatformPin() : options.pin;
  if (!pin || !pin.sha256 || !pin.assetName) {
    if (options.pin === undefined) {
      throw new MultiplayerError('UNSUPPORTED_PLATFORM', `${process.platform}-${process.arch}`);
    }
    throw new MultiplayerError(
      'KERNEL_DOWNLOAD_FAILED',
      '尚未钉扎陶瓦版本与 SHA-256；请先完成验收下载配置'
    );
  }

  await fs.mkdir(options.cacheDir, { recursive: true });
  const filePath = path.join(options.cacheDir, pin.assetName);
  const allowCache = options.allowCache !== false;

  if (allowCache) {
    try {
      const existing = await fs.readFile(filePath);
      try {
        const digest = assertSha256Matches(existing, pin.sha256, pin.assetName);
        return {
          filePath,
          sha256: digest,
          fromCache: true,
          mirrorId: 'cache'
        };
      } catch (error) {
        if (error instanceof MultiplayerError && error.code === 'KERNEL_HASH_MISMATCH') {
          await fs.unlink(filePath).catch(() => undefined);
        } else {
          throw error;
        }
      }
    } catch (error) {
      if (error instanceof MultiplayerError) throw error;
      /* ENOENT / other → continue to network */
    }
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const attemptTimeoutMs = options.attemptTimeoutMs ?? 30_000;
  const attempts: Array<{ id: string; url: string }> = options.assetUrl
    ? [{ id: 'override', url: options.assetUrl }]
    : TERRACOTTA_DOWNLOAD_ORDER.map((source) => ({
        id: source.id,
        url: source.buildUrl(pin.assetName, pin.version)
      }));

  const failures: string[] = [];

  for (const attempt of attempts) {
    if (options.signal?.aborted) {
      throw new MultiplayerError('SESSION_IDLE', '联机会话已取消');
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), attemptTimeoutMs);
    const onParentAbort = () => ctrl.abort();
    options.signal?.addEventListener('abort', onParentAbort, { once: true });
    try {
      const response = await fetchImpl(attempt.url, { signal: ctrl.signal });
      if (!response.ok) {
        failures.push(`${attempt.id}: HTTP ${response.status}`);
        continue;
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      try {
        const digest = assertSha256Matches(buffer, pin.sha256, pin.assetName);
        const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
        try {
          await fs.writeFile(tmpPath, buffer, { mode: 0o755 });
          await fs.rename(tmpPath, filePath);
        } catch (writeErr) {
          await fs.unlink(tmpPath).catch(() => undefined);
          throw writeErr;
        }
        return {
          filePath,
          sha256: digest,
          fromCache: false,
          mirrorId: attempt.id as DownloadTerracottaResult['mirrorId']
        };
      } catch (error) {
        if (error instanceof MultiplayerError && error.code === 'KERNEL_HASH_MISMATCH') {
          failures.push(`${attempt.id}: SHA-256 不匹配`);
          continue;
        }
        throw error;
      }
    } catch (error) {
      if (options.signal?.aborted) {
        throw new MultiplayerError('SESSION_IDLE', '联机会话已取消');
      }
      if (error instanceof MultiplayerError && error.code !== 'KERNEL_HASH_MISMATCH') {
        // unexpected codes bubble
        if (error.code !== 'KERNEL_DOWNLOAD_FAILED') throw error;
      }
      const detail = error instanceof Error ? error.message : String(error);
      failures.push(`${attempt.id}: ${detail}`);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onParentAbort);
    }
  }

  throw new MultiplayerError(
    'KERNEL_DOWNLOAD_FAILED',
    `所有镜像均无法下载联机内核（校验失败或网络错误）：${failures.join('；')}`
  );
}

export function sha256Hex(data: Buffer | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}
