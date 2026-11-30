import fs from 'node:fs/promises';
import path from 'node:path';
import { constants as fsConstants } from 'node:fs';
import { discardResponseBody, pipeResponseBodyToFile } from './installation/safeFetchBody.js';

export type ResumableHttpDownloadOptions = {
  url: string;
  partPath: string;
  /** Exact byte length when known. Omit to rely on integrity hashes / maxBytes only. */
  expectedSize?: number;
  /** Hard cap when expectedSize is omitted (default 4 GiB). */
  maxBytes?: number;
  signal: AbortSignal;
  onProgress?: (downloadedBytes: number) => void;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  /**
   * Validates each hop (initial URL and redirects). Must return an absolute URL string.
   * Defaults to accepting the URL as-is.
   */
  resolveUrl?: (url: string) => string;
  maxRedirects?: number;
};

/**
 * Downloads into a stable `.part` file with optional HTTP Range resume.
 * Callers verify sha1/size, then rename the part file into place.
 * When the server ignores Range (HTTP 200), the part file is truncated and replaced.
 */
export async function downloadToPartFile(options: ResumableHttpDownloadOptions): Promise<void> {
  const knownSize = options.expectedSize;
  const maxBytes = options.maxBytes ?? 4 * 1024 ** 3;
  if (knownSize !== undefined && (!Number.isSafeInteger(knownSize) || knownSize < 0)) {
    throw new Error('下载期望大小无效。');
  }
  if (knownSize === undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1)) {
    throw new Error('下载大小上限无效。');
  }
  if (knownSize === 0) {
    // Repair metadata may legitimately describe empty files (sha1 of empty + size 0).
    // Same link/safety rules as the nonempty path: never truncate a symlink/hard-link.
    await fs.mkdir(path.dirname(options.partPath), { recursive: true });
    try {
      const stat = await fs.lstat(options.partPath);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1) {
        throw new Error('断点临时文件必须是未链接的普通文件。');
      }
      await fs.rm(options.partPath, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await fs.writeFile(options.partPath, new Uint8Array(), { flag: 'wx' });
    options.onProgress?.(0);
    return;
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const resolveUrl = options.resolveUrl ?? ((value: string) => value);
  const maxRedirects = options.maxRedirects ?? 5;

  let existing = 0;
  try {
    const stat = await fs.lstat(options.partPath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1) {
      throw new Error('断点临时文件必须是未链接的普通文件。');
    }
    existing = stat.size;
    const limit = knownSize ?? maxBytes;
    if (existing === 0 || existing > limit) {
      await fs.rm(options.partPath, { force: true });
      existing = 0;
    } else if (knownSize !== undefined && existing === knownSize) {
      options.onProgress?.(existing);
      return;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (existing > 0) headers.Range = `bytes=${existing}-`;

  const response = await fetchWithRedirects({
    url: resolveUrl(options.url),
    fetchImpl,
    signal: options.signal,
    headers,
    resolveUrl,
    maxRedirects
  });

  // Announce connection activity so callers' idle watchdogs survive TTFB.
  options.onProgress?.(existing);

  if (response.status === 416) {
    await discardResponseBody(response.body);
    await fs.rm(options.partPath, { force: true });
    existing = 0;
    delete headers.Range;
    const retry = await fetchWithRedirects({
      url: resolveUrl(options.url),
      fetchImpl,
      signal: options.signal,
      headers,
      resolveUrl,
      maxRedirects
    });
    if (!retry.ok || !retry.body) {
      await discardResponseBody(retry.body);
      throw new Error(`下载失败：HTTP ${retry.status}`);
    }
    await writeBody(retry, options, 0, 'wx');
    return;
  }

  if (existing > 0 && response.status === 206) {
    const contentRange = response.headers.get('content-range') ?? '';
    const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRange.trim());
    if (!match || Number(match[1]) !== existing) {
      await discardResponseBody(response.body);
      await fs.rm(options.partPath, { force: true });
      existing = 0;
      delete headers.Range;
      const full = await fetchWithRedirects({
        url: resolveUrl(options.url),
        fetchImpl,
        signal: options.signal,
        headers,
        resolveUrl,
        maxRedirects
      });
      if (!full.ok || !full.body) {
        await discardResponseBody(full.body);
        throw new Error(`下载失败：HTTP ${full.status}`);
      }
      await writeBody(full, options, 0, 'wx');
      return;
    }
    if (!response.body) throw new Error(`下载失败：HTTP ${response.status}`);
    await writeBody(response, options, existing, 'r+');
    return;
  }

  // Server ignored Range or this is a fresh download — replace the part file.
  if (!response.ok || !response.body) {
    await discardResponseBody(response.body);
    throw new Error(`下载失败：HTTP ${response.status}`);
  }
  if (existing > 0) await fs.rm(options.partPath, { force: true });
  await writeBody(response, options, 0, 'wx');
}

export async function promoteVerifiedPartFile(partPath: string, targetPath: string): Promise<void> {
  const existsMessage = '目标文件已存在，默认不覆盖。';
  try {
    // Hard-link is atomic and fails with EEXIST when the destination already exists
    // (including the Windows rename-overwrite race the previous check+rename allowed).
    await fs.link(partPath, targetPath);
    await fs.unlink(partPath);
    return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') throw new Error(existsMessage);
    if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'ENOTSUP') throw error;
  }
  try {
    await fs.copyFile(partPath, targetPath, fsConstants.COPYFILE_EXCL);
    await fs.unlink(partPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(existsMessage);
    throw error;
  }
}

async function writeBody(
  response: Response,
  options: ResumableHttpDownloadOptions,
  startBytes: number,
  flags: 'wx' | 'r+'
): Promise<void> {
  const knownSize = options.expectedSize;
  const limit = knownSize ?? (options.maxBytes ?? 4 * 1024 ** 3);
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && startBytes + contentLength > limit) {
    await discardResponseBody(response.body);
    throw new Error(`下载响应超过元数据 size：期望 ${limit}，响应 ${startBytes + contentLength}。`);
  }

  if (!response.body) {
    throw new Error('下载响应缺少正文。');
  }

  let downloaded = startBytes;
  if (flags === 'r+') {
    // Truncate then append via r+ open handled by pipe with flags; ensure start offset.
    const handle = await fs.open(options.partPath, 'r+');
    try {
      await handle.truncate(startBytes);
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  options.onProgress?.(downloaded);
  const maxAdditional = limit - startBytes;
  try {
    const written = await pipeResponseBodyToFile(response.body, options.partPath, {
      signal: options.signal,
      flags: flags === 'r+' ? 'a' : flags,
      maxBytes: maxAdditional,
      onBytes: (n) => {
        downloaded = startBytes + n;
        options.onProgress?.(downloaded);
      }
    });
    downloaded = startBytes + written;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/download exceeded maxBytes/i.test(msg)) {
      throw new Error(`下载响应超过元数据 size：期望 ${limit}。`);
    }
    throw error;
  }

  if (knownSize !== undefined && downloaded !== knownSize) {
    throw new Error(`下载不完整：期望 ${knownSize} 字节，实际 ${downloaded}。`);
  }
}

async function fetchWithRedirects(options: {
  url: string;
  fetchImpl: typeof fetch;
  signal: AbortSignal;
  headers: Record<string, string>;
  resolveUrl: (url: string) => string;
  maxRedirects: number;
}): Promise<Response> {
  let currentUrl = options.resolveUrl(options.url);
  for (let redirectCount = 0; redirectCount <= options.maxRedirects; redirectCount += 1) {
    const response = await options.fetchImpl(currentUrl, {
      signal: options.signal,
      redirect: 'manual',
      headers: options.headers
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    if (redirectCount === options.maxRedirects) throw new Error('下载重定向次数过多。');
    const location = response.headers.get('location');
    await discardResponseBody(response.body);
    if (!location) throw new Error('下载重定向缺少 Location。');
    currentUrl = options.resolveUrl(new URL(location, currentUrl).toString());
  }
  throw new Error('下载重定向次数过多。');
}

/** Simple worker-pool runner for bounded concurrency. */
export async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  shouldStop?: () => boolean
): Promise<void> {
  const limit = Math.max(1, Math.min(64, Math.floor(concurrency) || 1));
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      if (shouldStop?.()) return;
      const index = next;
      next += 1;
      if (index >= items.length) return;
      await worker(items[index]!, index);
    }
  });
  await Promise.all(runners);
}
