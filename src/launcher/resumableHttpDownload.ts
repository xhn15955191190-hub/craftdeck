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

export type SegmentedHttpDownloadOptions = ResumableHttpDownloadOptions & {
  expectedSize: number;
  /** Number of parallel HTTP Range workers (default 6, clamped 2..8). */
  segments?: number;
  /** Fixed chunk size in bytes for dynamic work-stealing (default 2 MiB for >=12 MiB files). */
  chunkSize?: number;
  /** Per-chunk idle timeout in ms (default 15_000). */
  segmentIdleTimeoutMs?: number;
  /** Retries per individual chunk on transient transport drop (default 4). */
  segmentRetries?: number;
  /** Keep partPath + .chunks.json on abort/transient failure so retry resumes completed chunks (default true). */
  persistResume?: boolean;
};

type ChunkCheckpoint = {
  totalSize: number;
  chunkSize: number;
  done: number[];
};

async function assertRegularUnlinkedOrMissing(filePath: string): Promise<import('node:fs').Stats | null> {
  try {
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1) {
      throw new Error('断点临时文件必须是未链接的普通文件。');
    }
    return stat;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function readChunkCheckpoint(
  checkpointPath: string,
  totalSize: number,
  chunkSize: number,
  totalChunks: number
): Promise<Set<number> | null> {
  const stat = await assertRegularUnlinkedOrMissing(checkpointPath);
  if (!stat || stat.size === 0 || stat.size > 512 * 1024) return null;
  try {
    const raw = JSON.parse(await fs.readFile(checkpointPath, 'utf8')) as Partial<ChunkCheckpoint>;
    if (raw.totalSize !== totalSize || raw.chunkSize !== chunkSize || !Array.isArray(raw.done)) {
      return null;
    }
    const done = new Set<number>();
    for (const idx of raw.done) {
      if (typeof idx === 'number' && Number.isInteger(idx) && idx >= 0 && idx < totalChunks) {
        done.add(idx);
      }
    }
    return done;
  } catch {
    return null;
  }
}

async function writeChunkCheckpointFile(
  checkpointPath: string,
  totalSize: number,
  chunkSize: number,
  doneSet: ReadonlySet<number>
): Promise<void> {
  const payload: ChunkCheckpoint = {
    totalSize,
    chunkSize,
    done: Array.from(doneSet).sort((a, b) => a - b)
  };
  const tmpPath = `${checkpointPath}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(payload), 'utf8');
  await fs.rename(tmpPath, checkpointPath);
}

/**
 * Dynamic work-stealing chunked HTTP Range downloader for large files (>= 1.5 MiB).
 *
 * Splits large files into 2 MiB chunks downloaded by a parallel worker pool (default 6 workers)
 * with per-chunk retries and persistent `.chunks.json` checkpoints on disk. If a connection drops
 * or the user cancels mid-download, retrying resumes immediately from the exact completed chunks
 * instead of restarting from byte 0.
 *
 * If the server ignores `Range` (returns HTTP 200 instead of 206), seamlessly streams that
 * single response to `partPath` with zero wasted requests.
 */
export async function downloadSegmentedToPartFile(options: SegmentedHttpDownloadOptions): Promise<void> {
  const totalSize = options.expectedSize;
  if (!Number.isSafeInteger(totalSize) || totalSize < 1) {
    throw new Error('下载期望大小无效。');
  }
  const concurrency = Math.max(2, Math.min(8, Math.floor(options.segments ?? 6)));
  if (totalSize < concurrency * 64 * 1024) {
    return downloadToPartFile(options);
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const resolveUrl = options.resolveUrl ?? ((value: string) => value);
  const maxRedirects = options.maxRedirects ?? 5;
  const segmentIdleMs = options.segmentIdleTimeoutMs ?? 15_000;
  const segmentRetries = Math.max(1, Math.min(6, options.segmentRetries ?? 4));
  const persistResume = options.persistResume !== false;
  const baseHeaders: Record<string, string> = { ...(options.headers ?? {}) };

  const chunkSize = options.chunkSize !== undefined
    ? Math.max(64 * 1024, Math.min(8 * 1024 * 1024, Math.floor(options.chunkSize)))
    : (totalSize >= 12 * 1024 * 1024
      ? 2 * 1024 * 1024
      : Math.max(512 * 1024, Math.ceil(totalSize / concurrency)));

  const ranges: Array<{ start: number; end: number }> = [];
  for (let start = 0; start < totalSize; start += chunkSize) {
    const end = Math.min(totalSize - 1, start + chunkSize - 1);
    ranges.push({ start, end });
  }
  if (ranges.length <= 1) {
    return downloadToPartFile(options);
  }

  const checkpointPath = `${options.partPath}.chunks.json`;
  const checkpointTmpPath = `${checkpointPath}.tmp`;

  // Refuse symlink/hardlink partPath or checkpoint before touching disk
  await fs.mkdir(path.dirname(options.partPath), { recursive: true });
  const existingPartStat = await assertRegularUnlinkedOrMissing(options.partPath);
  const existingDone = existingPartStat && existingPartStat.size === totalSize
    ? await readChunkCheckpoint(checkpointPath, totalSize, chunkSize, ranges.length)
    : null;

  const doneSet = new Set<number>();
  let resuming = false;
  if (existingDone && existingDone.size > 0) {
    for (const idx of existingDone) doneSet.add(idx);
    if (doneSet.size === ranges.length) {
      await fs.rm(checkpointPath, { force: true }).catch(() => undefined);
      await fs.rm(checkpointTmpPath, { force: true }).catch(() => undefined);
      options.onProgress?.(totalSize);
      return;
    }
    resuming = true;
  } else {
    if (existingPartStat) {
      await fs.rm(options.partPath, { force: true });
    }
    await fs.rm(checkpointPath, { force: true }).catch(() => undefined);
    await fs.rm(checkpointTmpPath, { force: true }).catch(() => undefined);
  }

  let resolvedFinalUrl = resolveUrl(options.url);
  let probe: Response | undefined;
  const seg0 = ranges[0]!;

  if (!resuming) {
    // Probe Chunk 0 first (also resolves final redirected URL once for all sibling chunks)
    const firstRes = await fetchWithRedirectsTracked({
      url: resolvedFinalUrl,
      fetchImpl,
      signal: options.signal,
      headers: { ...baseHeaders, Range: `bytes=${seg0.start}-${seg0.end}` },
      resolveUrl,
      maxRedirects
    });
    resolvedFinalUrl = firstRes.finalUrl;
    probe = firstRes.response;

    // Fallback gracefully if server ignores Range and returns 200 full body
    if (probe.status === 200) {
      if (!probe.body) throw new Error('下载失败：HTTP 200 缺少正文');
      await writeBody(probe, options, 0, 'wx');
      return;
    }

    const contentRange = probe.headers.get('content-range') ?? '';
    const crMatch = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRange.trim());
    if (
      probe.status !== 206
      || !probe.body
      || !crMatch
      || Number(crMatch[1]) !== seg0.start
      || Number(crMatch[2]) !== seg0.end
      || (crMatch[3] !== '*' && Number(crMatch[3]) !== totalSize)
    ) {
      await discardResponseBody(probe.body);
      if (!probe.ok && probe.status !== 206) {
        throw new Error(`下载失败：HTTP ${probe.status}`);
      }
      // Unexpected 206 range shape -> fall back safely to standard single-stream download
      return downloadToPartFile({ ...options, url: resolvedFinalUrl });
    }
  }

  const handle = await fs.open(options.partPath, resuming ? 'r+' : 'wx');
  const segAbort = new AbortController();
  const combinedSignal = AbortSignal.any([options.signal, segAbort.signal]);
  const chunkBytes = new Array<number>(ranges.length).fill(0);
  for (const idx of doneSet) {
    const r = ranges[idx]!;
    chunkBytes[idx] = r.end - r.start + 1;
  }
  const reportTotal = () => {
    let sum = 0;
    for (let i = 0; i < chunkBytes.length; i += 1) sum += chunkBytes[i]!;
    options.onProgress?.(sum);
  };
  if (resuming) {
    reportTotal();
  }

  let checkpointChain: Promise<void> = Promise.resolve();
  const scheduleCheckpointSave = () => {
    if (!persistResume) return;
    const snapshot = new Set(doneSet);
    checkpointChain = checkpointChain.then(() =>
      writeChunkCheckpointFile(checkpointPath, totalSize, chunkSize, snapshot).catch(() => undefined)
    );
  };

  async function writeSegmentResponse(
    res: Response,
    segIdx: number,
    start: number,
    end: number
  ): Promise<void> {
    const expectedLen = end - start + 1;
    if (!res.body) throw new Error(`分片 ${segIdx} 缺少正文`);
    const reader = res.body.getReader();
    let written = 0;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const localAbort = new AbortController();
    const onParentAbort = () => localAbort.abort(combinedSignal.reason);
    combinedSignal.addEventListener('abort', onParentAbort, { once: true });

    const bumpWatchdog = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        localAbort.abort(new Error(`分片 ${segIdx} 下载超时`));
        void reader.cancel().catch(() => undefined);
      }, segmentIdleMs);
      watchdog.unref?.();
    };

    try {
      bumpWatchdog();
      while (true) {
        if (localAbort.signal.aborted) {
          throw localAbort.signal.reason ?? new Error(`分片 ${segIdx} 已中断`);
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        bumpWatchdog();
        if (written + value.byteLength > expectedLen) {
          throw new Error(`分片 ${segIdx} 数据超出预期大小`);
        }
        let off = 0;
        while (off < value.byteLength) {
          const resWrite = await handle.write(value, off, value.byteLength - off, start + written + off);
          if (!resWrite.bytesWritten) throw new Error(`分片 ${segIdx} 写入失败`);
          off += resWrite.bytesWritten;
        }
        written += value.byteLength;
        chunkBytes[segIdx] = written;
        reportTotal();
      }
      if (written !== expectedLen) {
        throw new Error(`分片 ${segIdx} 下载不完整：期望 ${expectedLen}，实际 ${written}`);
      }
    } finally {
      clearTimeout(watchdog);
      combinedSignal.removeEventListener('abort', onParentAbort);
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  }

  async function fetchAndWriteSegment(segIdx: number, start: number, end: number): Promise<void> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= segmentRetries; attempt += 1) {
      combinedSignal.throwIfAborted();
      chunkBytes[segIdx] = 0;
      const attemptAbort = new AbortController();
      const attemptSignal = AbortSignal.any([combinedSignal, attemptAbort.signal]);
      const connectTimer = setTimeout(() => attemptAbort.abort(new Error(`分片 ${segIdx} 连接超时`)), segmentIdleMs);
      connectTimer.unref?.();
      try {
        const { response, finalUrl } = await fetchWithRedirectsTracked({
          url: resolvedFinalUrl,
          fetchImpl,
          signal: attemptSignal,
          headers: { ...baseHeaders, Range: `bytes=${start}-${end}` },
          resolveUrl,
          maxRedirects
        });
        clearTimeout(connectTimer);
        resolvedFinalUrl = finalUrl;
        if (response.status !== 206) {
          await discardResponseBody(response.body);
          throw new Error(`分片 ${segIdx} 返回 HTTP ${response.status}`);
        }
        const cr = response.headers.get('content-range') ?? '';
        const crMatch = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(cr.trim());
        if (crMatch && (Number(crMatch[1]) !== start || Number(crMatch[2]) !== end || (crMatch[3] !== '*' && Number(crMatch[3]) !== totalSize))) {
          await discardResponseBody(response.body);
          throw new Error(`分片 ${segIdx} Content-Range 不匹配`);
        }
        await writeSegmentResponse(response, segIdx, start, end);
        return;
      } catch (err) {
        clearTimeout(connectTimer);
        lastErr = err;
        if (combinedSignal.aborted) throw err;
        if (attempt < segmentRetries) {
          const delay = 350 * (2 ** (attempt - 1)) + Math.floor(Math.random() * 150);
          await new Promise<void>((resolve, reject) => {
            const onAb = () => { clearTimeout(t); reject(combinedSignal.reason ?? new Error('Aborted')); };
            const t = setTimeout(() => { combinedSignal.removeEventListener('abort', onAb); resolve(); }, delay);
            combinedSignal.addEventListener('abort', onAb, { once: true });
          });
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(`分片 ${segIdx} 下载失败`);
  }

  const pendingQueue: number[] = [];
  for (let i = 0; i < ranges.length; i += 1) {
    if (doneSet.has(i)) continue;
    if (!resuming && i === 0) continue; // handled by initial probe worker
    pendingQueue.push(i);
  }
  let queueCursor = 0;
  let firstError: unknown;

  const runQueueWorker = async () => {
    while (true) {
      if (combinedSignal.aborted) return;
      const pos = queueCursor;
      queueCursor += 1;
      if (pos >= pendingQueue.length) return;
      const segIdx = pendingQueue[pos]!;
      const r = ranges[segIdx]!;
      try {
        await fetchAndWriteSegment(segIdx, r.start, r.end);
        doneSet.add(segIdx);
        scheduleCheckpointSave();
      } catch (err) {
        if (!firstError) {
          firstError = err;
          segAbort.abort(err);
        }
        return;
      }
    }
  };

  try {
    if (!resuming) {
      await handle.truncate(totalSize);
    }
    const workers: Array<Promise<void>> = [];
    if (!resuming && probe) {
      const initialProbe = probe;
      workers.push(
        (async () => {
          try {
            await writeSegmentResponse(initialProbe, 0, seg0.start, seg0.end).catch(async (err) => {
              if (combinedSignal.aborted) throw err;
              return fetchAndWriteSegment(0, seg0.start, seg0.end);
            });
            doneSet.add(0);
            scheduleCheckpointSave();
            await runQueueWorker();
          } catch (err) {
            if (!firstError) {
              firstError = err;
              segAbort.abort(err);
            }
          }
        })()
      );
      const siblingWorkers = Math.min(concurrency - 1, pendingQueue.length);
      for (let w = 0; w < siblingWorkers; w += 1) {
        workers.push(runQueueWorker());
      }
    } else {
      const activeWorkers = Math.min(concurrency, pendingQueue.length);
      for (let w = 0; w < activeWorkers; w += 1) {
        workers.push(runQueueWorker());
      }
    }

    await Promise.allSettled(workers);
    if (firstError) throw firstError;
    if (options.signal.aborted) throw options.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
    if (doneSet.size !== ranges.length) {
      throw new Error(`分片下载未完成：已完成 ${doneSet.size}/${ranges.length}`);
    }
  } catch (err) {
    segAbort.abort(err);
    await checkpointChain;
    await handle.close().catch(() => undefined);
    if (persistResume && doneSet.size > 0) {
      await writeChunkCheckpointFile(checkpointPath, totalSize, chunkSize, doneSet).catch(() => undefined);
    } else {
      await fs.rm(options.partPath, { force: true }).catch(() => undefined);
      await fs.rm(checkpointPath, { force: true }).catch(() => undefined);
      await fs.rm(checkpointTmpPath, { force: true }).catch(() => undefined);
    }
    throw err;
  }

  await checkpointChain;
  await handle.close();
  await fs.rm(checkpointPath, { force: true }).catch(() => undefined);
  await fs.rm(checkpointTmpPath, { force: true }).catch(() => undefined);
}

async function fetchWithRedirectsTracked(options: {
  url: string;
  fetchImpl: typeof fetch;
  signal: AbortSignal;
  headers: Record<string, string>;
  resolveUrl: (url: string) => string;
  maxRedirects: number;
}): Promise<{ response: Response; finalUrl: string }> {
  let currentUrl = options.resolveUrl(options.url);
  for (let redirectCount = 0; redirectCount <= options.maxRedirects; redirectCount += 1) {
    const response = await options.fetchImpl(currentUrl, {
      signal: options.signal,
      redirect: 'manual',
      headers: options.headers
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) {
      return { response, finalUrl: currentUrl };
    }
    if (redirectCount === options.maxRedirects) throw new Error('下载重定向次数过多。');
    const location = response.headers.get('location');
    await discardResponseBody(response.body);
    if (!location) throw new Error('下载重定向缺少 Location。');
    currentUrl = options.resolveUrl(new URL(location, currentUrl).toString());
  }
  throw new Error('下载重定向次数过多。');
}
