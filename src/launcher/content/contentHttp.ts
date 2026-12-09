import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isNonSymlinkRealpathEquivalent } from '../pathSecurity.js';
import { downloadSegmentedToPartFile, downloadToPartFile } from '../resumableHttpDownload.js';
import { createReadStream } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { ContentFile } from '../../desktop/launcherContentSchemas.js';
import { getMcimFileRateLimiter, mcimContentFileUrl } from './contentFileMirror.js';
import { resolveMcimTestBase } from './contentMcimTestBase.js';

export const CONTENT_USER_AGENT = 'MinecraftAICompanion/launcher (+https://github.com/xhn15955191190-hub/minecraft-ai-teammate)';
const downloadHosts = new Set(['mod.mcimirror.top', 'cdn.modrinth.com', 'github.com', 'raw.githubusercontent.com', 'gitlab.com',
  'release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com',
  'mediafilez.forgecdn.net', 'media.forgecdn.net', 'edge.forgecdn.net', 'mediafiles.forgecdn.net']);
export class ContentError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'ContentError'; }
}

/** Bound MCIM file-mirror Retry-After waits before falling through to the official CDN. */
export const MAX_MCIM_FILE_COOLDOWN_WAIT_MS = 60_000;
export function safeContentUrl(value: string, api = false, trustedOrigins?: Iterable<string>): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new ContentError('content_url_invalid', '下载地址无效。'); }
  const allowed = api ? new Set(['api.modrinth.com', 'api.curseforge.com', 'mod.mcimirror.top']) : downloadHosts;
  const host = url.hostname.toLowerCase();
  const testBase = resolveMcimTestBase();
  if (testBase) {
    try {
      const origin = new URL(testBase);
      const originHost = origin.hostname.toLowerCase();
      if (host === originHost && (url.protocol === origin.protocol) && !url.username && !url.password) {
        // Dev-only loopback MCIM mock (http://127.0.0.1:port) — never widens production hosts.
        return url;
      }
    } catch { /* fall through to production checks */ }
  }
  if (trustedOrigins) {
    for (const candidate of trustedOrigins) {
      try {
        const trusted = new URL(candidate);
        if (
          url.protocol === 'https:'
          && trusted.protocol === 'https:'
          && host === trusted.hostname.toLowerCase()
          && !url.username && !url.password
          && !trusted.username && !trusted.password
          && (!url.port || url.port === '443')
          && (!trusted.port || trusted.port === '443')
        ) {
          return url;
        }
      } catch { /* ignore invalid trusted origin entries */ }
    }
  }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || !allowed.has(host)) {
    throw new ContentError('content_url_untrusted', '该下载来源尚未支持，请从项目页面核对来源。');
  }
  return url;
}

/** Validate HMCL server-manifest fileApi base (HTTPS only); used as a pinned trusted download origin. */
export function safeHmclFileApi(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new ContentError('pack_file_api_invalid', 'HMCL 整合包在线文件源地址无效，仅支持 HTTPS。'); }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || !url.hostname) {
    throw new ContentError('pack_file_api_invalid', 'HMCL 整合包在线文件源地址无效，仅支持 HTTPS。');
  }
  // Reject empty host quirks and require a concrete origin for overrides downloads.
  return url;
}
async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('The operation was aborted.', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function fetchContentJson(fetcher: typeof fetch, url: string, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<unknown> {
  safeContentUrl(url, true);
  const maxAttempts = 3;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      signal?.throwIfAborted();
      const response = await fetcher(url, {
        headers: { 'User-Agent': CONTENT_USER_AGENT, Accept: 'application/json', ...headers },
        signal: AbortSignal.any([AbortSignal.timeout(20_000), ...(signal ? [signal] : [])]),
        redirect: 'error'
      });
      if (response.status === 429) throw new ContentError('content_rate_limited', '资源服务请求过于频繁，请稍后重试。');
      if (response.status === 401 || response.status === 403) throw new ContentError('content_provider_denied', '资源服务尚未授权，或作者未开放第三方分发。');
      if (!response.ok || !response.body) {
        if (response.status >= 500 && attempt < maxAttempts) {
          await response.body?.cancel?.().catch(() => undefined);
          await sleepAbortable(350 * attempt, signal);
          continue;
        }
        throw new ContentError('content_provider_unavailable', '资源服务暂时不可用，请稍后重试。');
      }
      const chunks: Uint8Array[] = []; let size = 0;
      for await (const chunk of response.body) { size += chunk.byteLength; if (size > 8 * 1024 * 1024) throw new ContentError('content_response_oversized', '资源目录响应超过限制。'); chunks.push(chunk); }
      try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { throw new ContentError('content_response_invalid', '资源服务返回了无法识别的数据。'); }
    } catch (error) {
      if (signal?.aborted || isContentAbortError(error)) {
        throw new DOMException('The operation was aborted.', 'AbortError');
      }
      if (error instanceof ContentError) {
        if (error.code === 'content_provider_unavailable' && attempt < maxAttempts) {
          lastError = error;
          await sleepAbortable(350 * attempt, signal);
          continue;
        }
        throw error;
      }
      lastError = error;
      if (attempt < maxAttempts) {
        await sleepAbortable(350 * attempt, signal);
        continue;
      }
      throw new ContentError('content_provider_unavailable', '资源服务暂时不可用，请稍后重试。');
    }
  }
  if (lastError instanceof ContentError) throw lastError;
  throw new ContentError('content_provider_unavailable', '资源服务暂时不可用，请稍后重试。');
}
/** POST variant for provider APIs that take a JSON body (e.g. hash lookups). */
export async function fetchContentJsonPost(fetcher: typeof fetch, url: string, body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<unknown> {
  try {
    safeContentUrl(url, true);
    const response = await fetcher(url, { method: 'POST', headers: { 'User-Agent': CONTENT_USER_AGENT, Accept: 'application/json', 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body), signal: AbortSignal.any([AbortSignal.timeout(25000), ...(signal ? [signal] : [])]), redirect: 'error' });
    if (response.status === 429) throw new ContentError('content_rate_limited', '资源服务请求过于频繁，请稍后重试。');
    if (response.status === 401 || response.status === 403) throw new ContentError('content_provider_denied', '资源服务尚未授权，或作者未开放第三方分发。');
    if (!response.ok || !response.body) throw new ContentError('content_provider_unavailable', '资源服务暂时不可用，请稍后重试。');
    const chunks: Uint8Array[] = []; let size = 0;
    for await (const chunk of response.body) { size += chunk.byteLength; if (size > 8 * 1024 * 1024) throw new ContentError('content_response_oversized', '资源目录响应超过限制。'); chunks.push(chunk); }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw new ContentError('content_response_invalid', '资源服务返回了无法识别的数据。'); }
  } catch (error) {
    if (error instanceof ContentError) throw error;
    if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
      throw new DOMException('The operation was aborted.', 'AbortError');
    }
    throw new ContentError('content_provider_unavailable', '资源服务暂时不可用，请稍后重试。');
  }
}

export function safeRelativeContentPath(value: string): string {
  const parts = value.replaceAll('\\', '/').split('/');
  if (!value || value.length > 1024 || parts.some(part => !part || part === '.' || part === '..' || /[\u0000-\u001f<>:"|?*]/.test(part)
    || /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new ContentError('content_path_invalid', '整合包包含无效的文件路径。');
  }
  return parts.join('/');
}
export async function assertRegularDirectory(directory: string): Promise<string> {
  if (!path.isAbsolute(directory) || /^[\\/]{2}/.test(directory)) throw new ContentError('content_directory_invalid', '请选择本机绝对目录。');
  const target = path.resolve(directory); const stat = await fs.lstat(target);
  const actual = await fs.realpath(target);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !(await isNonSymlinkRealpathEquivalent(target, actual))) {
    throw new ContentError('content_directory_invalid', '请选择本机常规目录。');
  }
  return actual;
}
export async function resolveContentTarget(root: string, relative: string, createParents = false): Promise<string> {
  const normalized = safeRelativeContentPath(relative); const rootPath = await assertRegularDirectory(root);
  let current = rootPath;
  for (const part of normalized.split('/').slice(0, -1)) {
    current = path.join(current, part);
    if (createParents) await fs.mkdir(current, { recursive: false }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    await assertRegularDirectory(current);
  }
  const target = path.join(rootPath, normalized);
  try { const stat = await fs.lstat(target); if (!stat.isFile() || stat.isSymbolicLink()) throw new ContentError('content_target_invalid', '目标文件不是常规文件。'); }
  catch (error) { if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error; }
  return target;
}
export async function hashContentFile(file: string, algorithm: 'sha256' | 'sha1' | 'sha512' | 'md5' = 'sha256'): Promise<string> {
  const hash = createHash(algorithm); for await (const chunk of createReadStream(file)) hash.update(chunk); return hash.digest('hex');
}
const SEGMENTED_MIN_BYTES = 1_572_864; // 1.5 MiB: engage multi-segment HTTP Range acceleration
let mcimPassthroughUntil = 0;
const activePartialKeys = new Set<string>();

/**
 * Build an optional user-configured HTTPS reverse-proxy mirror URL for Modrinth/CurseForge files.
 * Strictly enforces HTTPS, no embedded credentials, no query/hash, and default port 443.
 */
export function resolveCustomContentMirrorUrl(
  customMirrorBase: string | undefined,
  officialUrl: string
): { url: string; origin: string } | undefined {
  const trimmed = customMirrorBase?.trim();
  if (!trimmed) return undefined;
  let base: URL;
  let official: URL;
  try {
    base = new URL(trimmed);
    official = new URL(officialUrl);
  } catch {
    return undefined;
  }
  if (
    base.protocol !== 'https:'
    || !base.hostname
    || base.username
    || base.password
    || base.search
    || base.hash
    || (base.port && base.port !== '443')
  ) {
    return undefined;
  }
  const host = official.hostname.toLowerCase();
  const isModrinthFile = host === 'cdn.modrinth.com' && official.pathname.startsWith('/data/');
  const isCurseForgeFile = (
    host === 'mediafilez.forgecdn.net'
    || host === 'media.forgecdn.net'
    || host === 'edge.forgecdn.net'
    || host === 'mediafiles.forgecdn.net'
  ) && official.pathname.startsWith('/files/');
  if (!isModrinthFile && !isCurseForgeFile) return undefined;
  const basePath = base.pathname.replace(/\/+$/, '');
  return {
    url: `${base.origin}${basePath}${official.pathname}${official.search}`,
    origin: base.origin
  };
}

function normalizeOfficialContentUrls(officialUrl: string): string[] {
  const urls: string[] = [];
  try {
    const parsed = new URL(officialUrl);
    const host = parsed.hostname.toLowerCase();
    // CurseForge retired edge.forgecdn.net on many files; mediafilez.forgecdn.net serves HTTP 206 reliably.
    if ((host === 'edge.forgecdn.net' || host === 'media.forgecdn.net') && parsed.pathname.startsWith('/files/')) {
      const preferred = new URL(officialUrl);
      preferred.hostname = 'mediafilez.forgecdn.net';
      urls.push(preferred.toString());
    }
  } catch { /* ignore */ }
  if (!urls.includes(officialUrl)) urls.push(officialUrl);
  return urls;
}

async function tryRestoreFromContentCache(
  cacheDir: string | undefined,
  sha1: string | undefined,
  knownSize: number | undefined,
  target: string
): Promise<number | null> {
  if (!cacheDir || !sha1 || !/^[a-f\d]{40}$/i.test(sha1)) return null;
  const key = sha1.toLowerCase();
  const cachedPath = path.join(cacheDir, key.slice(0, 2), key);
  try {
    const stat = await fs.lstat(cachedPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1) return null;
    if (knownSize !== undefined && stat.size !== knownSize) return null;
    const actualSha1 = await hashContentFile(cachedPath, 'sha1');
    if (actualSha1 !== key) {
      await fs.rm(cachedPath, { force: true }).catch(() => undefined);
      return null;
    }
    await fs.copyFile(cachedPath, target);
    return stat.size;
  } catch {
    return null;
  }
}

export async function storeInContentCache(
  cacheDir: string | undefined,
  sha1: string | undefined,
  sourcePath: string
): Promise<void> {
  if (!cacheDir || !sha1 || !/^[a-f\d]{40}$/i.test(sha1)) return;
  const key = sha1.toLowerCase();
  const bucketDir = path.join(cacheDir, key.slice(0, 2));
  const cachedPath = path.join(bucketDir, key);
  try {
    await fs.mkdir(bucketDir, { recursive: true });
    try {
      const existing = await fs.lstat(cachedPath);
      if (existing.isFile() && !existing.isSymbolicLink() && existing.size > 0) return;
    } catch { /* not cached yet */ }
    const tmp = `${cachedPath}.${randomUUID()}.tmp`;
    await fs.copyFile(sourcePath, tmp);
    await fs.rename(tmp, cachedPath).catch(async () => {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
    });
  } catch {
    /* best-effort cache */
  }
}

async function moveFileAcrossVolumes(sourcePath: string, targetPath: string): Promise<void> {
  try {
    await fs.rename(sourcePath, targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'ENOTSUP') throw error;
    await fs.copyFile(sourcePath, targetPath);
    await fs.unlink(sourcePath).catch(() => undefined);
  }
}

async function removePartAndCheckpoints(partPath: string): Promise<void> {
  await fs.rm(partPath, { force: true }).catch(() => undefined);
  await fs.rm(`${partPath}.chunks.json`, { force: true }).catch(() => undefined);
  await fs.rm(`${partPath}.chunks.json.tmp`, { force: true }).catch(() => undefined);
}

/** Stages an exact file. No target is promoted until its caller commits the operation. */
export async function downloadContentFile(options: { file: ContentFile; target: string; fetcher?: typeof fetch; signal: AbortSignal; onBytes?: (bytes: number) => void; idleTimeoutMs?: number; trustedOrigins?: Iterable<string>; cacheDir?: string; customMirrorUrl?: string }): Promise<void> {
  const { file, signal } = options;
  signal.throwIfAborted();
  if (!file.url) throw new ContentError('content_distribution_disabled', '作者未开放该文件的第三方下载，请使用项目页面提供的方式获取。');
  const knownSize = file.size;
  const hasKnownSize = knownSize !== undefined;
  if (hasKnownSize && (!Number.isSafeInteger(knownSize) || knownSize < 1 || knownSize > 4 * 1024 ** 3)) {
    throw new ContentError('content_size_invalid', '资源文件大小无效或超出限制。');
  }
  const hashes = Object.entries(file.hashes).filter(([algorithm, hash]) => {
    const length = { sha1: 40, sha512: 128, md5: 32 }[algorithm as 'sha1'];
    return typeof hash === 'string' && hash.length === length && /^[a-f\d]+$/i.test(hash);
  });
  if (!hashes.length) throw new ContentError('content_hash_missing', '资源服务没有提供可验证的文件哈希。');
  await fs.mkdir(path.dirname(options.target), { recursive: true });
  await assertRegularDirectory(path.dirname(options.target));

  // Fast-path: instant verified local SHA-1 content cache hit (0 ms, skips network on retries/shared mods!)
  const sha1Hash = typeof file.hashes.sha1 === 'string' && /^[a-f\d]{40}$/i.test(file.hashes.sha1)
    ? file.hashes.sha1.toLowerCase()
    : undefined;
  const cachedBytes = await tryRestoreFromContentCache(options.cacheDir, sha1Hash, hasKnownSize ? knownSize : undefined, options.target);
  if (cachedBytes !== null) {
    options.onBytes?.(cachedBytes);
    return;
  }

  // Use a persistent SHA-1 partial directory under cacheDir for large files (>= 1.5 MiB)
  // so canceling or dropping a 92 MB modpack resumes from exact completed 2 MiB chunks on retry!
  const usePersistentPartial = Boolean(
    options.cacheDir
    && sha1Hash
    && hasKnownSize
    && knownSize! >= SEGMENTED_MIN_BYTES
    && !activePartialKeys.has(sha1Hash)
  );
  let downloadRoot: string;
  let stagingDir: string;
  if (usePersistentPartial && options.cacheDir && sha1Hash) {
    activePartialKeys.add(sha1Hash);
    await fs.mkdir(options.cacheDir, { recursive: true });
    await assertRegularDirectory(options.cacheDir);
    downloadRoot = path.join(options.cacheDir, 'partial');
    stagingDir = path.join(downloadRoot, sha1Hash);
    await assertContentStagingAncestorsSafe(options.cacheDir, stagingDir);
  } else {
    downloadRoot = path.join(path.dirname(options.target), '.companion-download');
    stagingDir = path.join(downloadRoot, path.basename(options.target));
    await assertContentStagingAncestorsSafe(path.dirname(options.target), stagingDir);
  }
  await fs.mkdir(stagingDir, { recursive: true });
  await assertRegularDirectory(stagingDir);
  const temporary = path.join(stagingDir, 'download.part');
  await assertContentPartSafe(temporary);

  const officialUrls = normalizeOfficialContentUrls(file.url);
  const customMirror = resolveCustomContentMirrorUrl(options.customMirrorUrl, file.url);
  const effectiveTrustedOrigins = customMirror
    ? [...(options.trustedOrigins ?? []), customMirror.origin]
    : options.trustedOrigins;
  const mirrorCandidate = mcimContentFileUrl(file.url);
  const skipMcimPassthrough = !resolveMcimTestBase() && Date.now() < mcimPassthroughUntil;
  const mcimUrl = mirrorCandidate && !skipMcimPassthrough ? mirrorCandidate : undefined;
  const candidates: string[] = [];
  if (customMirror) candidates.push(customMirror.url);
  if (mcimUrl && !candidates.includes(mcimUrl)) candidates.push(mcimUrl);
  for (const u of officialUrls) {
    if (!candidates.includes(u)) candidates.push(u);
  }
  let lastError: unknown;
  let promoted = false;
  let preservePartialOnExit = false;
  let reportedBytes = 0;
  const emitProgress = (downloaded: number) => {
    if (downloaded > reportedBytes) {
      const delta = downloaded - reportedBytes;
      reportedBytes = downloaded;
      options.onBytes?.(delta);
    }
  };

  try {
    for (let index = 0; index < candidates.length; index++) {
      const url = candidates[index]!;
      const isMcimMirror = Boolean(mcimUrl && url === mcimUrl);
      const isCustomMirror = Boolean(customMirror && url === customMirror.url);
      const isMirror = isMcimMirror || isCustomMirror;
      const maxAttempts = isMirror ? 2 : 4;
      // Never reuse a non-checkpointed partial file across different hosts; keep verified-size
      // persistent `.chunks.json` resume state intact when falling back after a 404/cooldown skip.
      if (index > 0) {
        const hasCheckpoint = await fs.lstat(`${temporary}.chunks.json`).then(s => s.isFile()).catch(() => false);
        if (!hasCheckpoint) {
          await removePartAndCheckpoints(temporary);
        }
      }

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        signal.throwIfAborted();
        try {
          if (isMcimMirror) {
            const readiness = await waitMcimFileCooldown(signal);
            if (readiness === 'bypass') break;
          }
          await downloadContentFileAttempt({
            url,
            temporary,
            file,
            knownSize: hasKnownSize ? knownSize : undefined,
            hashes,
            signal,
            fetcher: options.fetcher ?? fetch,
            trustedOrigins: effectiveTrustedOrigins,
            onProgressTotal: emitProgress,
            idleTimeoutMs: options.idleTimeoutMs ?? (isMirror ? 15_000 : 25_000),
            isMirror,
            isMcimMirror,
            allowSegmented: true
          });
          await moveFileAcrossVolumes(temporary, options.target);
          promoted = true;
          await storeInContentCache(options.cacheDir, sha1Hash, options.target);
          return;
        } catch (error) {
          if (signal.aborted || isContentAbortError(error)) {
            if (usePersistentPartial) preservePartialOnExit = true;
            throw new DOMException('The operation was aborted.', 'AbortError');
          }
          lastError = error;

          // Keep `.part` + `.chunks.json` for resume on transient transport drops/timeouts;
          // wipe them on hash/size mismatch or 404.
          const keepPart = isTransientResumeError(error);
          if (!keepPart) {
            await removePartAndCheckpoints(temporary);
          } else if (usePersistentPartial) {
            preservePartialOnExit = true;
          }

          if (isMcimMirror && error instanceof ContentError && error.code === 'content_rate_limited') {
            const limiter = getMcimFileRateLimiter();
            const retryAfter = (error as ContentError & { retryAfter?: string | null }).retryAfter;
            limiter.note429(retryAfter ?? undefined, 'auto');
            if (index + 1 < candidates.length) break;
            await waitMcimFileCooldown(signal);
            continue;
          }
          if (isMirror && error instanceof ContentError && error.code === 'content_not_found' && index + 1 < candidates.length) {
            // File missing on mirror: immediately fall back to next source.
            break;
          }
          if (isRecoverableContentDownloadError(error) && attempt < maxAttempts) {
            const backoffMs = Math.min(3_500, 400 * (2 ** (attempt - 1)) + Math.floor(Math.random() * 180));
            await sleepAbortable(backoffMs, signal);
            continue;
          }
          if (isMirror && isRecoverableContentDownloadError(error) && index + 1 < candidates.length) {
            break;
          }
          if (error instanceof ContentError) throw error;
          throw new ContentError('content_download_failed', '资源文件暂时无法下载。');
        }
      }
    }
    if (lastError instanceof ContentError) throw lastError;
    throw new ContentError('content_download_failed', '资源文件暂时无法下载。');
  } finally {
    if (usePersistentPartial && sha1Hash) {
      activePartialKeys.delete(sha1Hash);
    }
    if (!promoted && !preservePartialOnExit) {
      await removePartAndCheckpoints(temporary);
    }
    // Concurrency-safe cleanup: remove only THIS file's staging folder (unless preserving persistent resume),
    // and remove the shared parent directory only when empty so sibling concurrent workers stay intact.
    if (promoted || !preservePartialOnExit) {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      await fs.rmdir(downloadRoot).catch(() => undefined);
    }
  }
}

async function waitMcimFileCooldown(signal: AbortSignal): Promise<'ready' | 'bypass'> {
  const limiter = getMcimFileRateLimiter();
  // Long or circuit-open cooldowns must not block official CDN fallthrough.
  if (limiter.isTemporarilyUnavailable()) return 'bypass';
  while (limiter.isCoolingDown()) {
    signal.throwIfAborted();
    const waitMs = limiter.cooldownRemainingMs();
    if (waitMs <= 0) break;
    if (waitMs > MAX_MCIM_FILE_COOLDOWN_WAIT_MS) return 'bypass';
    // Abortable sleep: do not call limiter.waitCooldown (uninterruptible).
    await abortableDelay(waitMs, signal);
  }
  signal.throwIfAborted();
  return 'ready';
}

async function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new DOMException('The operation was aborted.', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    // Race the limiter sleep (testable / fake-clock) against abort so cancel
    // rejects promptly without waiting out Retry-After.
    await Promise.race([getMcimFileRateLimiter().waitCooldown(ms), aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function isContentAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'AbortError') return true;
  return error instanceof Error && error.name === 'AbortError';
}

function isTransientResumeError(error: unknown): boolean {
  if (!(error instanceof ContentError)) {
    return error instanceof Error;
  }
  return error.code === 'content_download_failed'
    || error.code === 'content_download_timeout'
    || error.code === 'content_provider_unavailable';
}

function isRecoverableContentDownloadError(error: unknown): boolean {
  if (!(error instanceof ContentError)) {
    return error instanceof Error; // network / HTTP errors from resumable download
  }
  return error.code === 'content_integrity_failed'
    || error.code === 'content_not_found'
    || error.code === 'content_download_failed'
    || error.code === 'content_download_timeout'
    || error.code === 'content_provider_unavailable'
    || error.code === 'content_rate_limited';
}

async function downloadContentFileAttempt(options: {
  url: string;
  temporary: string;
  file: ContentFile;
  knownSize?: number;
  hashes: Array<[string, string | undefined]>;
  signal: AbortSignal;
  fetcher: typeof fetch;
  onProgressTotal?: (downloadedBytes: number) => void;
  idleTimeoutMs?: number;
  isMirror: boolean;
  isMcimMirror?: boolean;
  trustedOrigins?: Iterable<string>;
  allowSegmented?: boolean;
}): Promise<void> {
  const { file, signal, temporary, knownSize } = options;
  const transport = new AbortController();
  const downloadSignal = AbortSignal.any([signal, transport.signal]);
  const timeout = new ContentError('content_download_timeout', '资源下载长时间没有响应，请检查网络后重试。');
  const idleTimeoutMs = options.idleTimeoutMs ?? 25_000;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const refreshWatchdog = () => {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => transport.abort(timeout), idleTimeoutMs);
    watchdog.unref();
  };
  const fetcher = wrapContentDownloadFetcher(options.fetcher, options.isMirror, Boolean(options.isMcimMirror));
  try {
    refreshWatchdog();
    // Use dynamic 2 MiB work-stealing chunked Range download for large files (>= 1.5 MiB),
    // including resuming any existing `.chunks.json` checkpoint on disk.
    let hasExistingPart = false;
    let hasChunksCheckpoint = false;
    try {
      const st = await fs.lstat(temporary);
      hasExistingPart = st.isFile() && st.size > 0;
    } catch { /* no existing part */ }
    try {
      const cst = await fs.lstat(`${temporary}.chunks.json`);
      hasChunksCheckpoint = cst.isFile() && cst.size > 0;
    } catch { /* no checkpoint */ }
    const useSegmented = Boolean(
      knownSize !== undefined
      && knownSize >= SEGMENTED_MIN_BYTES
      && (hasChunksCheckpoint || (options.allowSegmented && !hasExistingPart))
    );
    if (useSegmented && knownSize !== undefined) {
      const segments = knownSize >= 8 * 1024 * 1024 ? 6 : 4;
      await downloadSegmentedToPartFile({
        url: options.url,
        partPath: temporary,
        expectedSize: knownSize,
        segments,
        segmentIdleTimeoutMs: Math.min(idleTimeoutMs, 15_000),
        segmentRetries: 4,
        persistResume: true,
        signal: downloadSignal,
        fetchImpl: fetcher,
        headers: { 'User-Agent': CONTENT_USER_AGENT },
        resolveUrl: (value) => safeContentUrl(value, false, options.trustedOrigins).toString(),
        onProgress: (downloaded) => {
          refreshWatchdog();
          options.onProgressTotal?.(downloaded);
        }
      });
    } else {
      await downloadToPartFile({
        url: options.url,
        partPath: temporary,
        ...(knownSize !== undefined ? { expectedSize: knownSize } : { maxBytes: 4 * 1024 ** 3 }),
        signal: downloadSignal,
        fetchImpl: fetcher,
        headers: { 'User-Agent': CONTENT_USER_AGENT },
        resolveUrl: (value) => safeContentUrl(value, false, options.trustedOrigins).toString(),
        onProgress: (downloaded) => {
          refreshWatchdog();
          options.onProgressTotal?.(downloaded);
        }
      });
    }
    clearTimeout(watchdog);
    watchdog = undefined;
    if (downloadSignal.aborted && transport.signal.reason === timeout) {
      try {
        const finished = await fs.stat(temporary);
        if (knownSize !== undefined && finished.size !== knownSize) throw timeout;
      } catch (error) {
        if (error === timeout) throw timeout;
        throw timeout;
      }
    } else {
      downloadSignal.throwIfAborted();
    }
    for (const [algorithm, expected] of options.hashes) {
      const actual = await hashContentFile(temporary, algorithm as 'sha1' | 'sha512' | 'md5');
      if (actual !== expected!.toLowerCase()) {
        throw new ContentError('content_integrity_failed', '资源文件校验失败，请重试。');
      }
    }
    const stat = await fs.stat(temporary);
    if (knownSize !== undefined && stat.size !== knownSize) {
      throw new ContentError('content_integrity_failed', '资源文件大小与目录记录不一致。');
    }
    signal.throwIfAborted();
  } catch (error) {
    if (signal.aborted || isContentAbortError(error)) throw new DOMException('The operation was aborted.', 'AbortError');
    if (transport.signal.reason === timeout) throw timeout;
    if (error instanceof ContentError) throw error;
    const message = error instanceof Error ? error.message : '';
    const httpMatch = /HTTP\s+(\d{3})/.exec(message);
    if (httpMatch) {
      const status = Number(httpMatch[1]);
      if (status === 404) throw new ContentError('content_not_found', '镜像或官方文件不存在。');
      if (status === 429) {
        const rate = new ContentError('content_rate_limited', '资源服务请求过于频繁，请稍后重试。') as ContentError & { retryAfter?: string | null };
        rate.retryAfter = null;
        throw rate;
      }
    }
    throw new ContentError('content_download_failed', '资源文件暂时无法下载。');
  } finally {
    clearTimeout(watchdog);
    transport.abort();
  }
}

function wrapContentDownloadFetcher(fetcher: typeof fetch, isMirror: boolean, isMcimMirror: boolean): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await fetcher(input, init);
    if (!isMirror) return response;
    // Detect when mod.mcimirror.top is just 302-redirecting back to official overseas CDN
    // so subsequent modpack files skip the extra TLS+302 hop for 10 minutes.
    if (
      isMcimMirror
      && !resolveMcimTestBase()
      && [301, 302, 303, 307, 308].includes(response.status)
      && typeof input === 'string'
      && input.includes('mod.mcimirror.top')
    ) {
      const loc = response.headers.get('location') ?? '';
      if (loc.includes('cdn.modrinth.com') || loc.includes('forgecdn.net')) {
        mcimPassthroughUntil = Date.now() + 10 * 60_000;
      }
    }
    if (response.status === 429) {
      const rate = new ContentError('content_rate_limited', '资源服务请求过于频繁，请稍后重试。') as ContentError & { retryAfter?: string | null };
      rate.retryAfter = response.headers.get('retry-after');
      throw rate;
    }
    if (response.status === 404) {
      throw new ContentError('content_not_found', '镜像文件不存在。');
    }
    return response;
  }) as typeof fetch;
}

async function assertContentStagingAncestorsSafe(targetParent: string, stagingDir: string): Promise<void> {
  let cursor = stagingDir;
  while (true) {
    try {
      const stat = await fs.lstat(cursor);
      if (stat.isSymbolicLink()) throw new ContentError('content_target_invalid', '下载暂存路径含符号链接或 junction，已拒绝。');
      if (stat.isDirectory()) await assertRegularDirectory(cursor);
    } catch (error) {
      if (error instanceof ContentError) throw error;
      if (!(error && typeof error === 'object' && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT')) throw error;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor || path.resolve(parent) === path.resolve(targetParent)) break;
    cursor = parent;
  }
}

async function assertContentPartSafe(partPath: string): Promise<void> {
  try {
    const stat = await fs.lstat(partPath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1) {
      throw new ContentError('content_target_invalid', '断点临时文件必须是未链接的普通文件。');
    }
  } catch (error) {
    if (error instanceof ContentError) throw error;
    if (!(error && typeof error === 'object' && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT')) throw error;
  }
}

