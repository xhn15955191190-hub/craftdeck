import './undiciPausedGuard.js';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, writeFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { LaunchPrecheck, MinecraftFolder, Version, type ResolvedLibrary } from '@xmcl/core';
import {
  ProgressTrackerMultiple,
  createDefaultNodeInstallRuntime,
  createFabricInstallWorkflow,
  createQuiltInstallWorkflow,
  createJavaRuntimeInstallWorkflow,
  createModernForgeInstallWorkflow,
  executeInstallManifest,
  executeInstallWorkflow,
  resolveAssetMetadataInstallManifest,
  resolveAssetObjectInstallFiles,
  resolveForgeArtifactVersion,
  resolveLibraryInstallFiles,
  resolveMinecraftJarInstallFile,
  resolveMinecraftVersionJsonInstallFile,
  type InstallEvent,
  type InstallFile,
  type InstallManifest,
  type InstallRuntime,
  type JavaCommand,
  type JavaRuntimeTarget
} from '@xmcl/installer';
import { downloadMultiple } from '@xmcl/file-transfer';
import type { GameInstallationLoader, GameInstallationRequest, GameInstallationStep, GameVersionCatalog, LoaderVersionCatalog } from '../../desktop/gameInstallationSchemas.js';
import { readJavaVersion } from '../javaRuntimeManager.js';
import { installTemurinWindowsJre } from './temurinRuntimeInstall.js';
import { discardResponseBody } from './safeFetchBody.js';
import { atomicJson, installationError, sourcesUnavailableError, officialSourceUnavailableError, downloadExhaustedError, hasCode, extractMirrorRateLimitedError, isNetworkTransportError, mapOfficialOnlyFetchError, safeDirectory, readBoundedJson, inside, exists, redactDiagnosticText, samePath } from './installationFiles.js';
import { createInstallationDownloadOptions } from './installationTransport.js';
import { OfficialFirstConcurrencyDispatcher } from './officialFirstConcurrencyDispatcher.js';
import { scrubTemurinFallbackDetail, temurinFallbackErrorCode } from './temurinFallbackDiagnostics.js';
import type { SourceFaultMode } from './sourceFaultInjection.js';
import { BMCLAPI_ORIGIN, InstallationSources, metadataCategory, type SourceEvent } from './installationSources.js';
import { createMirrorAwareDownloadController, downloadWithBmclapiRateLimitRetry, runWithDownloadIdentityHint, markDownloadIdentityMirrorCompleted, type DownloadSourceMode } from './downloadSourcePolicy.js';
import { getAppVersion } from '../../desktop/dataVersion.js';


const LOCAL_FS_ERROR_CODES = new Set(['EISDIR', 'ENOSPC', 'EACCES', 'EPERM', 'EEXIST', 'EROFS', 'EBUSY', 'EIO']);

function errorCode(error: unknown): string {
  if (!error || typeof error !== 'object' || !('code' in error)) return '';
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' || typeof code === 'number' ? String(code) : '';
}

function isLocalFilesystemError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (LOCAL_FS_ERROR_CODES.has(errorCode(error))) return true;
  if (error instanceof AggregateError) return error.errors.some(isLocalFilesystemError);
  return false;
}

/** Map XMCL exhausted *network* downloads to Chinese sources_unavailable; preserve local FS errors + rate-limit. */
function mapExhaustedDownloadError(error: unknown, options?: { hasMirrorCandidate?: boolean }): never {
  const rateLimitedDirect = extractMirrorRateLimitedError(error);
  if (rateLimitedDirect) throw rateLimitedDirect;
  if (hasCode(error, 'sources_unavailable')) throw error;
  if (hasCode(error, 'official_source_unavailable')) throw error;
  if (isLocalFilesystemError(error)) throw error;
  if (error instanceof AggregateError) {
    const reasons = error.errors ?? [];
    if (reasons.length > 0 && reasons.every((item) => hasCode(item, 'official_source_unavailable'))) {
      throw reasons[0];
    }
    // If every child already chose an exhausted-download code, prefer dual-source when any did.
    if (reasons.some((item) => hasCode(item, 'sources_unavailable'))) {
      throw sourcesUnavailableError();
    }
    if (options?.hasMirrorCandidate === false) throw officialSourceUnavailableError();
    throw sourcesUnavailableError();
  }
  if (error && typeof error === 'object') {
    const name = 'name' in error && typeof (error as { name?: unknown }).name === 'string'
      ? (error as { name: string }).name
      : '';
    const message = error instanceof Error ? error.message : '';
    if (name === 'DownloadError' || /All urls failed/i.test(message)) {
      throw downloadExhaustedError(options?.hasMirrorCandidate !== false);
    }
  }
  if (options?.hasMirrorCandidate === false) throw officialSourceUnavailableError();
  // Raw DNS/connect (e.g. ENOTFOUND) from undici before XMCL wraps DownloadError.
  // Past the official-only branch above ⇒ treat as mirror-backed / dual-source.
  if (isNetworkTransportError(error)) throw sourcesUnavailableError();
  throw error;
}

export type InstallationEngineContext = {
  request: GameInstallationRequest; stagingRoot: string; signal: AbortSignal; javaPath?: string;
  progress: (bytes: number, totalBytes: number) => void;
  downloadSourceMode?: DownloadSourceMode;
  /** @deprecated prefer downloadSourceMode */
  mirrorAcceleration?: boolean;
  /** Explicit opt-in for Temurin GitHub third-party proxies; default off. */
  allowTemurinGithubProxies?: boolean;
  sourceLog?: (event: SourceEvent) => void;
  sources?: InstallationSources;
};
export interface GameInstallationEngine {
  ensureJava(context: InstallationEngineContext): Promise<string>;
  installMinecraft(context: InstallationEngineContext): Promise<void>;
  installLoader(context: InstallationEngineContext): Promise<void>;
  installDependencies(context: InstallationEngineContext): Promise<void>;
  prepareNatives(context: InstallationEngineContext): Promise<void>;
}
export const installationStepLabels: Record<GameInstallationStep['id'], string> = {
  java: '准备 Java 运行环境', minecraft: '安装 Minecraft 原版', loader: '安装加载器',
  dependencies: '补齐依赖与游戏资源', natives: '准备本机运行库', commit: '校验并提交新实例'
};
const manifestUrl = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';
const userAgent = `MinecraftAICompanion/${getAppVersion()} (Windows Java launcher)`;
const officialHosts = new Set(['piston-meta.mojang.com', 'piston-data.mojang.com', 'launchermeta.mojang.com',
  'launcher.mojang.com', 'resources.download.minecraft.net', 'libraries.minecraft.net', 'meta.fabricmc.net', 'meta.quiltmc.org',
  'maven.fabricmc.net', 'maven.quiltmc.org', 'maven.minecraftforge.net', 'maven.neoforged.net']);
export type InstallationFetch = typeof globalThis.fetch;

/** BMCLAPI CDN frontends observed on 302 Location headers (hostname only; no path trust). */
export function isAllowedBmclapiRedirectHost(hostname: string): boolean {
  if (hostname === 'bmclapi2.bangbang93.com') return true;
  if (officialHosts.has(hostname)) return true;
  if (/^bmclapi\d*\.sakura\.sld\.tw$/i.test(hostname)) return true;
  if (/^bmclapi\d*\.hurtmc\.com$/i.test(hostname)) return true;
  return false;
}

const METADATA_REDIRECT_HOP_LIMIT = 3;

function checkedUrl(value: string, allowMirror = false): string {
  const url = new URL(value);
  const hostOk = officialHosts.has(url.hostname) || (allowMirror && url.origin === BMCLAPI_ORIGIN);
  if (url.protocol !== 'https:' || url.username || url.password || !hostOk) throw installationError('untrusted_metadata_url', '安装元数据包含不受支持的下载来源。');
  return url.toString();
}

/** Follow BMCLAPI CDN redirects only — allowlisted hosts, hop-limited, HTTPS-only. */
function checkedRedirectUrl(value: string, base: string): string {
  const url = new URL(value, base);
  if (url.protocol !== 'https:' || url.username || url.password || !isAllowedBmclapiRedirectHost(url.hostname)) {
    throw installationError('untrusted_metadata_url', '安装元数据包含不受支持的下载来源。');
  }
  return url.toString();
}
function sourcesFrom(context?: Pick<InstallationEngineContext, 'downloadSourceMode' | 'mirrorAcceleration' | 'sourceLog' | 'sources' | 'signal'> | InstallationSources | undefined, signal?: AbortSignal): InstallationSources {
  if (context instanceof InstallationSources) return context;
  if (context?.sources) return context.sources;
  const mode: DownloadSourceMode = context?.downloadSourceMode
    ?? (context?.mirrorAcceleration === false ? 'official' : 'auto');
  return new InstallationSources(mode, context?.sourceLog, signal ?? context?.signal);
}
function downloadCategoryFor(url: string) {
  try {
    const host = new URL(url).hostname;
    if (host === 'resources.download.minecraft.net' || host === 'bmclapi2.bangbang93.com' && url.includes('/assets/')) return 'assets' as const;
    if (host === 'libraries.minecraft.net' || host.includes('maven') || host === 'files.minecraftforge.net') return 'libraries' as const;
    return metadataCategory(url);
  } catch { return 'other' as const; }
}
function withMirrorUrls(urls: string[], sources: InstallationSources): string[] {
  if (!urls.length) return urls;
  return sources.urls(urls, downloadCategoryFor(urls[0]!));
}
function hasSha1Checksum(file: InstallFile): boolean {
  const value = file.checksum?.value?.trim() ?? '';
  return (file.checksum?.algorithm?.toLowerCase() ?? 'sha1') === 'sha1' && /^[a-f0-9]{40}$/i.test(value);
}
/** Mirror only when the file carries an independent SHA-1; otherwise keep the official host. */
function urlOrigin(value: string): string | undefined {
  try { return new URL(value).origin; } catch { return undefined; }
}
function mirrorInstallFiles(files: InstallFile[], sources: InstallationSources): InstallFile[] {
  return files.map((file) => {
    if (!hasSha1Checksum(file)) {
      // Keep caller-supplied multi-URL lists (e.g. Fabric profileUrls). Mark official-only only when no mirror URL is present.
      const hasMirror = file.urls.some((url) => urlOrigin(url) === BMCLAPI_ORIGIN);
      if (!hasMirror) {
        const official = file.urls[0];
        if (official) {
          sources.emit({ official, category: downloadCategoryFor(official) }, 'official-only', 'official');
        }
      }
      return file;
    }
    return { ...file, urls: withMirrorUrls(file.urls, sources) };
  });
}
/** Apply checksum-gated mirror URLs to an install plan. Exported for focused tests. */
export function mirrorInstallManifest(plan: InstallManifest, sources: InstallationSources): InstallManifest {
  return {
    ...plan,
    tasks: plan.tasks.map((task) => {
      if (task.type !== 'files') return task;
      // BMCLAPI package manifests diverge from Mojang SHA-1, but objects match their own SHAs.
      // When official is unreachable, allow the mirror JSON (validator only) and keep object SHA-1 checks.
      if (task.id === 'java-runtime-manifest') {
        // Keep checksum/size from the caller-pinned validated manifest so a second
        // download cannot substitute a different JSON (path-traversal) body.
        return {
          ...task,
          files: task.files.map((file) => ({
            ...file,
            urls: withMirrorUrls(file.urls, sources),
            validator: file.validator ?? 'json'
          }))
        };
      }
      return { ...task, files: mirrorInstallFiles(task.files, sources) };
    })
  };
}
function mirrorManifest(plan: InstallManifest, sources: InstallationSources): InstallManifest {
  return mirrorInstallManifest(plan, sources);
}

/** Reject HTML/non-JSON catalog bodies so mirrored reads fall back with a Chinese error. */
export function parseCatalogJson(text: string, invalidCatalogMessage: string, invalidMetadataMessage = '官方元数据无法解析，请稍后重试。'): unknown {
  const trimmed = text.trim();
  if (!trimmed || /<html[\s>]/i.test(trimmed) || trimmed.startsWith('<!')) {
    throw installationError('invalid_catalog', invalidCatalogMessage);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw installationError('invalid_metadata', invalidMetadataMessage);
  }
}

/** Schema-check Mojang java-runtime all.json for one platform/component entry. */
export function assertJavaRuntimeCatalog(index: unknown, platform: string, component: string): asserts index is Record<string, any> {
  if (!index || typeof index !== 'object' || Array.isArray(index)) {
    throw installationError('invalid_runtime', 'Java 运行库目录格式无效。');
  }
  const entry = (index as any)?.[platform]?.[component]?.[0];
  if (!entry?.manifest?.url || typeof entry.manifest.url !== 'string') {
    throw installationError('invalid_runtime', 'Java 运行库目录缺少当前平台条目。');
  }
}

/** Fetch + validate java-runtime catalog (mirror-aware). Exported for schema/fallback tests. */
export async function readJavaRuntimeCatalog(
  javaCatalogUrl: string,
  platform: string,
  component: string,
  options: { fetcher?: InstallationFetch; sources?: InstallationSources; signal?: AbortSignal } = {}
): Promise<any> {
  const fetcher = options.fetcher ?? fetch;
  const load = async (candidate: string) => {
    const text = await fetchText(candidate, options.signal, fetcher);
    const index = parseCatalogJson(text, 'Java 运行库目录格式无效。');
    assertJavaRuntimeCatalog(index, platform, component);
    return index;
  };
  if (options.sources?.enabled) return options.sources.read(javaCatalogUrl, 'java', load, options.signal);
  return load(checkedUrl(javaCatalogUrl));
}

async function fetchText(url: string, signal?: AbortSignal, fetcher: InstallationFetch = fetch, limit = 8 * 1024 * 1024): Promise<string> {
  const timeout = AbortSignal.timeout(30_000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const startedOnMirror = new URL(url).origin === BMCLAPI_ORIGIN;
  let current = startedOnMirror ? checkedUrl(url, true) : checkedUrl(url, false);
  let response: Response | undefined;
  for (let hop = 0; hop <= METADATA_REDIRECT_HOP_LIMIT; hop++) {
    response = await fetcher(current, {
      headers: { 'User-Agent': userAgent },
      // Manual redirects so BMCLAPI 302 targets are allowlisted with a hop limit.
      redirect: 'manual',
      signal: combined
    });
    if (response.status >= 300 && response.status < 400) {
      if (!startedOnMirror) {
        throw installationError('catalog_unavailable', '无法读取版本目录，请检查网络后重试；也可稍后重试或切换下载源。');
      }
      const location = response.headers.get('location');
      if (!location || hop === METADATA_REDIRECT_HOP_LIMIT) {
        throw installationError('catalog_unavailable', '无法读取版本目录，请检查网络后重试；也可稍后重试或切换下载源。');
      }
      // Drain/cancel any body before following.
      try { await response.body?.cancel(); } catch { /* ignore */ }
      current = checkedRedirectUrl(location, current);
      continue;
    }
    break;
  }
  if (!response || !response.ok || !response.body) {
    const err = installationError('catalog_unavailable', '无法读取版本目录，请检查网络后重试；也可稍后重试或切换下载源。');
    if (response && Number.isFinite(response.status)) {
      const enriched = err as Error & { statusCode?: number; retryAfter?: string };
      enriched.statusCode = response.status;
      // Preserve Retry-After so InstallationSources.read / MirrorRateLimiter
      // honor the mirror's cooldown instead of the 30s default (Codex P2).
      const retryAfter = response.headers.get('retry-after');
      if (retryAfter) enriched.retryAfter = retryAfter;
    }
    throw err;
  }
  const chunks: Uint8Array[] = [];
  const reader = response.body.getReader();
  let bytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.length;
      if (bytes > limit) { await reader.cancel(); throw installationError('metadata_too_large', '官方元数据超过读取上限。'); }
      chunks.push(next.value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks).toString('utf8');
}
const json = async (url: string, signal?: AbortSignal, fetcher?: InstallationFetch, limit?: number): Promise<any> => {
  const text = await fetchText(url, signal, fetcher, limit);
  try { return JSON.parse(text); } catch { throw installationError('invalid_metadata', '官方元数据无法解析，请稍后重试。'); }
};
/** Prefer HTTPS Maven hosts; keep NeoForge/Forge-specific mirrors first. */
function libraryUrls(library: ResolvedLibrary, sources?: InstallationSources): string[] {
  const artifact = library.download.path.replace(/\\/g, '/');
  if (!artifact || artifact.split('/').includes('..') || artifact.startsWith('/')) throw installationError('invalid_library_path', '依赖库目标路径无效。');
  const forge = library.groupId === 'net.minecraftforge' || library.groupId === 'cpw.mods';
  const candidates = forge ? [`https://maven.minecraftforge.net/${artifact}`] : [];
  if (library.groupId === 'net.neoforged') candidates.push(`https://maven.neoforged.net/releases/${artifact}`);
  if (library.download.url) {
    const url = new URL(library.download.url);
    if (url.hostname === 'files.minecraftforge.net' || url.hostname === 'maven.minecraftforge.net') {
      candidates.push(`https://maven.minecraftforge.net/${url.pathname.replace(/^\/?maven\//, '').replace(/^\//, '')}`);
    } else {
      if (url.protocol !== 'https:' || url.username || url.password) throw installationError('insecure_library_url', '依赖库下载来源不支持安全 HTTPS。');
      candidates.push(url.toString());
    }
  }
  if (!forge) candidates.push(`https://repo.maven.apache.org/maven2/${artifact}`);
  const official = [...new Set(candidates)];
  if (!sources || !official[0]) return official;
  // Mirror only after an independent SHA-1 exists; otherwise libraryHost would bypass mirrorInstallFiles.
  const sha1 = typeof library.download.sha1 === 'string' ? library.download.sha1.trim() : '';
  if (!/^[a-f0-9]{40}$/i.test(sha1)) {
    sources.emit({ official: official[0], category: downloadCategoryFor(official[0]) }, 'official-only', 'official');
    return official;
  }
  return withMirrorUrls(official, sources);
}
async function readJsonMaybeMirrored(
  url: string,
  sources: InstallationSources | undefined,
  signal: AbortSignal | undefined,
  fetcher: InstallationFetch | undefined,
  limit?: number,
  options?: { expectedSha1?: string; authenticatedOnly?: boolean }
) {
  const expectedSha1 = options?.expectedSha1?.trim();
  const authenticated = Boolean(expectedSha1 && /^[a-f0-9]{40}$/i.test(expectedSha1));
  const load = async (candidate: string) => {
    const text = await fetchText(candidate, signal, fetcher, limit);
    if (authenticated) {
      const digest = createHash('sha1').update(text, 'utf8').digest('hex');
      if (digest.toLowerCase() !== expectedSha1!.toLowerCase()) {
        throw installationError('invalid_version_metadata', 'Minecraft 版本元数据校验失败。');
      }
    }
    try { return JSON.parse(text); } catch { throw installationError('invalid_metadata', '官方元数据无法解析，请稍后重试。'); }
  };
  if (!sources || !sources.enabled) {
    try {
      return await load(checkedUrl(url));
    } catch (error) {
      mapOfficialOnlyFetchError(error);
    }
  }
  // Version JSON / authenticated payloads: mirror only when an independent SHA-1 can authenticate the body.
  // Exception: when preferred source is BMCLAPI (official probe failed), allow unauthenticated mirror
  // for catalogs that must be reachable for a first-time install (caller validates shape).
  if (options?.authenticatedOnly && !authenticated) {
    if (sources.preferredSource === 'bmclapi') {
      return sources.read(url, metadataCategory(url), load, signal);
    }
    return load(checkedUrl(url));
  }
  return sources.read(url, metadataCategory(url), load, signal);
}
async function readTextMaybeMirrored(url: string, sources: InstallationSources | undefined, signal: AbortSignal | undefined, fetcher: InstallationFetch | undefined, limit?: number) {
  if (!sources || !sources.enabled) {
    try {
      return await fetchText(url, signal, fetcher, limit);
    } catch (error) {
      mapOfficialOnlyFetchError(error);
    }
  }
  return sources.read(url, metadataCategory(url), (candidate) => fetchText(candidate, signal, fetcher, limit), signal);
}
async function versionManifest(signal?: AbortSignal, fetcher?: InstallationFetch, sources?: InstallationSources): Promise<any> {
  const load = async (candidate: string) => {
    const text = await fetchText(candidate, signal, fetcher);
    let value: any;
    try { value = JSON.parse(text); } catch { throw installationError('invalid_metadata', '官方元数据无法解析，请稍后重试。'); }
    if (typeof value?.latest?.release !== 'string' || typeof value.latest.snapshot !== 'string' || !Array.isArray(value.versions) || value.versions.length > 10_000) {
      throw installationError('invalid_catalog', '官方版本目录格式无效。');
    }
    return value;
  };
  if (sources?.enabled) return sources.read(manifestUrl, 'manifest', load, signal);
  try {
    return await load(checkedUrl(manifestUrl));
  } catch (error) {
    mapOfficialOnlyFetchError(error);
  }
}
export async function listMinecraftVersions(fetcher?: InstallationFetch, sources?: InstallationSources): Promise<GameVersionCatalog> {
  const value = await versionManifest(undefined, fetcher, sources);
  return { latest: { release: value.latest.release, snapshot: value.latest.snapshot }, versions: value.versions.filter((version: any) =>
    typeof version?.id === 'string' && /^[A-Za-z0-9_.+-]{1,100}$/.test(version.id)
      && typeof version.type === 'string' && typeof version.releaseTime === 'string').map((version: any) => {
    return { id: version.id, type: version.type, releaseTime: version.releaseTime };
  }) };
}

/** NeoForge for Minecraft 1.20.1 still publishes under net.neoforged:forge
 *  with versions `1.20.1-<loader>` (e.g. 1.20.1-47.1.106). The neoforge
 *  artifact line has no 20.1.* releases — packs declare dependencies.neoforge
 *  as the short loader version (47.1.100). Using neoforge/47.1.100 404s and
 *  surfaces as catalog_unavailable ("无法读取版本目录") → pack_game_installation_failed. */
export function usesLegacyNeoForgeForgeArtifact(minecraftVersion: string): boolean {
  return minecraftVersion === '1.20.1';
}

/** Normalize pack/UI loader versions to the Maven artifact coordinate for NeoForge. */
export function resolveNeoForgeArtifactVersion(minecraftVersion: string, loaderVersion: string): string {
  const trimmed = loaderVersion.trim();
  if (!usesLegacyNeoForgeForgeArtifact(minecraftVersion)) return trimmed;
  const prefix = `${minecraftVersion}-`;
  if (trimmed.startsWith(prefix)) return trimmed;
  return `${prefix}${trimmed}`;
}

export function resolveNeoForgeMavenProject(minecraftVersion: string): 'forge' | 'neoforge' {
  return usesLegacyNeoForgeForgeArtifact(minecraftVersion) ? 'forge' : 'neoforge';
}

export async function listLoaderVersions(minecraftVersion: string, loader: GameInstallationLoader, fetcher?: InstallationFetch, sources?: InstallationSources): Promise<LoaderVersionCatalog> {
  if (!/^[A-Za-z0-9_.+-]{1,100}$/.test(minecraftVersion)) throw installationError('invalid_request', 'Minecraft 版本标识无效。');
  const result: LoaderVersionCatalog = { minecraftVersion, loader, versions: [] };
  if (loader === 'vanilla') return result;
  if (loader === 'forge') {
    const forgeMetaUrl = 'https://maven.minecraftforge.net/net/minecraftforge/forge/maven-metadata.xml';
    const escapedMc = minecraftVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const forgeVersionRe = new RegExp(`<version>${escapedMc}-(\\d+(?:\\.\\d+){1,3})<\\/version>`, 'g');
    const loadForgeMeta = async (candidate: string) => {
      const xml = await fetchText(candidate, undefined, fetcher);
      // Reject non-Maven bodies (e.g. HTML/JSON error pages) so mirror falls back to official.
      if (!/<version>/.test(xml) || /<html[\s>]/i.test(xml)) {
        throw installationError('invalid_catalog', 'Forge 加载器目录格式无效。');
      }
      const versions = [...xml.matchAll(forgeVersionRe)].map((match) => match[1]!);
      let supported = [...new Set(versions)];
      if (minecraftVersion === '1.20.1') {
        supported = supported.filter((version) => {
          const [major, minor, patch] = version.split('.').map(Number);
          return major === 47 && ((minor ?? 0) > 3 || (minor === 3 && (patch ?? 0) >= 33));
        });
      }
      const sorted = supported.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      const recommended = (minecraftVersion === '1.20.1' && sorted.includes('47.3.33')) ? '47.3.33' : sorted[0];
      return sorted.map((version) => ({ version, recommended: version === recommended }));
    };
    result.versions = sources?.enabled
      ? await sources.read(forgeMetaUrl, 'maven', loadForgeMeta)
      : await loadForgeMeta(checkedUrl(forgeMetaUrl));
  } else if (loader === 'neoforge') {
    const parts = minecraftVersion.split('.');
    const first = Number(parts[0]);
    const isClassic = parts[0] === '1' && /^\d+$/.test(parts[1] ?? '');
    const isYearBased = Number.isInteger(first) && first >= 20 && /^\d+$/.test(parts[1] ?? '');
    if (!isClassic && !isYearBased) return result;
    if (usesLegacyNeoForgeForgeArtifact(minecraftVersion)) {
      // Legacy FancyModLoader line: net.neoforged:forge / 1.20.1-47.x.x → expose 47.x.x
      const data = await readJsonMaybeMirrored('https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/forge', sources, undefined, fetcher);
      if (!data || !Array.isArray(data.versions) || data.versions.length > 100_000) throw installationError('invalid_catalog', 'NeoForge 加载器目录格式无效。');
      const rawVersions: unknown[] = Array.isArray(data.versions) ? data.versions : [];
      const mcPrefix = `${minecraftVersion}-`;
      const matching: string[] = [...new Set(rawVersions.flatMap((version: unknown) => {
        if (typeof version !== 'string' || !version.startsWith(mcPrefix)) return [];
        const loaderPart = version.slice(mcPrefix.length);
        if (!/^[A-Za-z0-9_.+-]{1,100}$/.test(loaderPart)) return [];
        return [loaderPart];
      }))];
      const sorted = matching.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      const recommended = sorted.find((version) => !/-(?:beta|alpha)/i.test(version)) ?? sorted[0];
      result.versions = sorted.map((version) => ({ version, recommended: version === recommended }));
    } else {
      const prefixes = isYearBased
        ? [`${parts[0]}.${parts[1]}.${parts[2] ?? '0'}.`, `${parts[0]}.${parts[1]}.`]
        : [`${parts[1]}.${parts[2] ?? '0'}.`];
      const data = await readJsonMaybeMirrored('https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/neoforge', sources, undefined, fetcher);
      if (!data || !Array.isArray(data.versions) || data.versions.length > 100_000) throw installationError('invalid_catalog', 'NeoForge 加载器目录格式无效。');
      const rawVersions: unknown[] = Array.isArray(data.versions) ? data.versions : [];
      const matching: string[] = [...new Set(rawVersions.filter((version: unknown): version is string =>
        typeof version === 'string' && prefixes.some((p) => version.startsWith(p)) && /^[A-Za-z0-9_.+-]{1,100}$/.test(version)))];
      const sorted = matching.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      const recommended = sorted.find((version) => !/-(?:beta|alpha)/i.test(version)) ?? sorted[0];
      result.versions = sorted.map((version) => ({ version, recommended: version === recommended }));
    }
  } else if (loader === 'fabric') {
    const fabricUrl = `https://meta.fabricmc.net/v2/versions/loader/${encodeURIComponent(minecraftVersion)}`;
    const loadFabricCatalog = async (candidate: string) => {
      const text = await fetchText(candidate, undefined, fetcher);
      const metadata = parseCatalogJson(text, 'Fabric 加载器目录格式无效。');
      if (!Array.isArray(metadata) || metadata.length > 10_000) throw installationError('invalid_catalog', 'Fabric 加载器目录格式无效。');
      return metadata.map((item: any) => {
        if (typeof item?.loader?.version !== 'string' || !/^[0-9][A-Za-z0-9_.+-]{0,99}$/.test(item.loader.version)) {
          throw installationError('invalid_catalog', 'Fabric 加载器版本格式无效。');
        }
        return { version: item.loader.version, stable: item.loader.stable === true };
      });
    };
    // Validate shape inside the mirrored read so a bad mirror body falls back to official.
    result.versions = sources?.enabled
      ? await sources.read(fabricUrl, 'fabric', loadFabricCatalog)
      : await loadFabricCatalog(checkedUrl(fabricUrl));
  } else if (loader === 'quilt') {
    const quiltUrl = `https://meta.quiltmc.org/v3/versions/loader/${encodeURIComponent(minecraftVersion)}`;
    const loadQuiltCatalog = async (candidate: string) => {
      const text = await fetchText(candidate, undefined, fetcher);
      const metadata = parseCatalogJson(text, 'Quilt 加载器目录格式无效。');
      if (!Array.isArray(metadata) || metadata.length > 10_000) throw installationError('invalid_catalog', 'Quilt 加载器目录格式无效。');
      const versions = metadata.map((item: any) => {
        if (typeof item?.loader?.version !== 'string' || !/^[0-9][A-Za-z0-9_.+-]{0,99}$/.test(item.loader.version)) {
          throw installationError('invalid_catalog', 'Quilt 加载器版本格式无效。');
        }
        return { version: item.loader.version, recommended: false as boolean };
      });
      const recommended = versions.find((item) => !/-(?:beta|alpha)/i.test(item.version)) ?? versions[0];
      return versions.map((item) => ({ version: item.version, recommended: item.version === recommended?.version }));
    };
    result.versions = sources?.enabled
      ? await sources.read(quiltUrl, 'quilt', loadQuiltCatalog)
      : await loadQuiltCatalog(checkedUrl(quiltUrl));
  }
  return result;
}

/** Adapter for @xmcl/installer 6.3.x manifest/workflow API. No game process is started. */
interface SpawnedChildTracker {
  readonly closed: boolean;
  close(): void;
  track(child: ChildProcess): void;
  waitForAllExited(): Promise<void>;
}

function createSpawnedChildTracker(): SpawnedChildTracker {
  const pending = new Set<Promise<void>>();
  let closed = false;
  return {
    get closed() { return closed; },
    close() { closed = true; },
    track(child) {
      if (child.exitCode !== null || child.signalCode !== null) return;
      let mark!: () => void;
      const exited = new Promise<void>((resolve) => { mark = resolve; });
      const settle = () => { pending.delete(exited); mark(); };
      child.once('exit', settle);
      child.once('close', settle);
      pending.add(exited);
    },
    async waitForAllExited() {
      while (pending.size > 0) await Promise.all([...pending]);
    }
  };
}

/** Fixed Chinese copy for Forge/NeoForge processor failure — never include stderr. */
export function loaderProcessorFailedError(code: number | null, signal: NodeJS.Signals | null): ReturnType<typeof installationError> {
  const exit = code != null ? String(code) : (signal ? `signal ${signal}` : 'unknown');
  return installationError('loader_processor_failed', `加载器处理步骤失败（退出码 ${exit}）。请检查网络与 Java 后重试。`);
}

export async function waitJavaProcess(
  child: ChildProcess,
  onStderr?: (stderr: string) => void | Promise<void>
): Promise<void> {
  return new Promise((resolve, reject) => {
    const errorMsg: string[] = [];
    let outputLength = 0;
    // Drain stdout so a chatty Forge/NeoForge processor cannot fill the pipe and deadlock.
    child.stdout?.resume();
    child.stderr?.setEncoding('utf-8');
    child.stderr?.on('data', (chunk: string) => {
      const remaining = 4096 - outputLength;
      if (remaining <= 0) return;
      const clipped = chunk.slice(0, remaining);
      errorMsg.push(clipped);
      outputLength += clipped.length;
    });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code !== 0) {
        const stderr = errorMsg.join('');
        // Log raw stderr for support; never put it in the user-facing Error.message.
        void Promise.resolve(onStderr?.(stderr)).catch(() => undefined);
        reject(loaderProcessorFailedError(code, signal));
        return;
      }
      resolve();
    });
  });
}

async function statOrMissing(target: string): Promise<Awaited<ReturnType<typeof lstat>> | undefined> {
  return lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error?.code === 'ENOENT') return undefined;
    throw installationError('unsafe_runtime_path', '无法核查 Java 运行时目录，已停止安装。');
  });
}

/**
 * Before marker-based recursive delete, every existing ancestor from destination
 * up through minecraftRoot must be a real directory (lstat, no follow). Otherwise
 * `rm(destination, { recursive })` follows a junction and deletes an external tree
 * (Codex P1 on ensureJava cleanup).
 */
/** Shared Java runtime destinations with abort-ignored writers still settling. */
const runtimeWriterQuarantine = new Map<string, Promise<void>>();
let runtimeWriterQuarantineMs = 30_000;
/** Test-only: shorten quarantine wait so linger ownership fixtures stay fast. */
export function setRuntimeWriterQuarantineMsForTests(ms: number): void {
  runtimeWriterQuarantineMs = ms;
}

function noteRuntimeWriterQuarantine(destination: string, writers: Promise<void>): void {
  const key = path.resolve(destination);
  const tracked = writers.then(() => undefined, () => undefined).finally(() => {
    if (runtimeWriterQuarantine.get(key) === tracked) runtimeWriterQuarantine.delete(key);
  });
  runtimeWriterQuarantine.set(key, tracked);
}

async function awaitRuntimeWriterQuarantine(destination: string): Promise<void> {
  const key = path.resolve(destination);
  const pending = runtimeWriterQuarantine.get(key);
  if (!pending) return;
  let timer: NodeJS.Timeout | undefined;
  const outcome = await Promise.race([
    pending.then(() => 'stopped' as const, () => 'stopped' as const),
    new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), runtimeWriterQuarantineMs); }),
  ]);
  if (timer) clearTimeout(timer);
  if (outcome === 'timeout') {
    throw installationError('not_resumable', '上次 Java 运行库安装的后台步骤仍未结束，运行目录仍在隔离中。请稍后再试。');
  }
}

export async function assertRuntimePathUnlinked(
  destination: string,
  minecraftRoot: string
): Promise<void> {
  const root = path.resolve(minecraftRoot);
  let current = path.resolve(destination);
  for (;;) {
    const stat = await statOrMissing(current);
    if (stat?.isSymbolicLink()) {
      throw installationError('unsafe_runtime_path', 'Java 运行时目录是链接，已停止安装。');
    }
    if (stat && !stat.isDirectory() && !samePath(current, path.resolve(destination))) {
      // Ancestor that exists must be a directory; the leaf may be absent (ENOENT).
      throw installationError('unsafe_runtime_path', 'Java 运行时上级路径不是目录，已停止安装。');
    }
    if (samePath(current, root)) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

export async function guardExistingRuntime(destination: string, files: Record<string, { sha1: string }>): Promise<void> {
  const parentStat = await statOrMissing(path.dirname(destination));
  if (parentStat?.isSymbolicLink()) throw installationError('unsafe_runtime_path', 'Java 运行时目录是链接，已停止安装。');
  if (parentStat && !parentStat.isDirectory()) throw installationError('unsafe_runtime_path', 'Java 运行时上级路径不是目录，已停止安装。');
  const destinationStat = await statOrMissing(destination);
  if (!destinationStat) return;
  if (destinationStat.isSymbolicLink() || !destinationStat.isDirectory()) throw installationError('unsafe_runtime_path', 'Java 运行时目录不安全，已停止安装。');
  let visited = 0;
  const walk = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => {
      throw installationError('unsafe_runtime_path', '无法核查 Java 运行时目录内容，已停止安装。');
    });
    for (const entry of entries) {
      if (++visited > 30_000) throw installationError('invalid_runtime', 'Java 运行时目录文件数量异常。');
      if (entry.isSymbolicLink()) throw installationError('unsafe_runtime_path', 'Java 运行时目录包含链接，已停止安装。');
      if (entry.isDirectory()) await walk(path.join(directory, entry.name));
    }
  };
  await walk(destination);
  for (const [name, entry] of Object.entries(files)) {
    const target = path.join(destination, ...name.split('/'));
    const stat = await statOrMissing(target);
    if (!stat) continue;
    if (stat.isSymbolicLink() || !stat.isFile()) throw installationError('unsafe_runtime_path', 'Java 运行时文件不安全，已停止安装。');
    const digest = createHash('sha1').update(await readFile(target)).digest('hex');
    if (digest.toLowerCase() !== entry.sha1.toLowerCase()) {
      throw installationError('runtime_conflict', '已存在的 Java 运行时文件与官方清单不一致，已停止安装以免覆盖；请删除该运行时目录后重试，或手动选择 Java。');
    }
  }
}

/** Cap concurrent per-file openFd+download tasks AND the HTTP dispatcher limit.
 * Unbounded allSettled opened thousands of asset FDs and starved the 180s stall
 * setInterval (flaky0.3 / true-down P1). 32 kept the watchdog alive but acceptance
 * timing on f6aedea showed dependencies ~3× slower than main after circuit-open
 * (feat-auto 184s vs main-auto 67s). 128 restores parallelism closer to main while
 * still bounding handles well below the previous unbounded thousands. */
export const INSTALL_DOWNLOAD_PARALLELISM = 128;
/** BMCLAPI-only HTTP dispatch slots. Shared 128 hammered the flaky mirror
 * (timing-retest: UND_ERR_SOCKET + HTTP storms → breaker). Keep ≤ OpenBMCLAPI
 * community node download_max_conn (16); client ceiling is 8 (see MirrorRateLimiter)
 * while official keeps the full 128 budget. */
export const INSTALL_MIRROR_DOWNLOAD_PARALLELISM = 8;
const INSTALL_DOWNLOAD_FILE_CONCURRENCY = INSTALL_DOWNLOAD_PARALLELISM;

export class XmclInstallationEngine implements GameInstallationEngine {
  private readonly fetcher: InstallationFetch;
  private readonly cancelConfirmTimeoutMs: number;
  private readonly downloadStallMs: number;
  private readonly processorStallMs: number;
  private readonly downloadOptions: ReturnType<typeof createInstallationDownloadOptions>;
  private readonly sourceFaultMode: SourceFaultMode | null;

  constructor(
    fetcher: InstallationFetch = fetch,
    cancelConfirmTimeoutMs = 30_000,
    extras?: {
      downloadOptions?: ReturnType<typeof createInstallationDownloadOptions>;
      sourceFaultMode?: SourceFaultMode | null;
      downloadStallMs?: number;
      processorStallMs?: number;
    }
  ) {
    this.fetcher = fetcher;
    this.cancelConfirmTimeoutMs = cancelConfirmTimeoutMs;
    this.downloadOptions = extras?.downloadOptions ?? createInstallationDownloadOptions();
    this.sourceFaultMode = extras?.sourceFaultMode ?? null;
    this.downloadStallMs = extras?.downloadStallMs ?? 180_000;
    this.processorStallMs = extras?.processorStallMs ?? 30 * 60_000;
  }

  private createRuntime(
    context: InstallationEngineContext,
    childTracker: SpawnedChildTracker,
    runSignal: AbortSignal,
    onSourceSwitch?: (kind: 'fallback' | 'circuit-open' | 'circuit-half-open' | 'skip') => void
  ): {
    runtime: InstallRuntime;
    progressTracker: ProgressTrackerMultiple;
    priorityDispatcher: OfficialFirstConcurrencyDispatcher;
  } {
    const progressTracker = new ProgressTrackerMultiple();
    const runJava = async (command: JavaCommand): Promise<void> => {
      if (childTracker.closed) throw installationError('installation_run_closed', '安装任务已经结束，拒绝再启动处理器子进程。');
      const child = spawn(command.executable, command.args, {
        cwd: command.cwd,
        env: command.env ? { ...process.env, ...command.env } : undefined,
        windowsHide: true,
        signal: runSignal
      } as SpawnOptions);
      childTracker.track(child);
      await waitJavaProcess(child, async (stderr) => {
        if (!stderr) return;
        // Staging-only support log (not snapshot.message). Never persist raw credentials.
        await writeFile(path.join(context.stagingRoot, 'loader-processor-stderr.log'), redactDiagnosticText(stderr), 'utf8');
      });
    };
    const sources = sourcesFrom(context);
    const mirrorOrigin = BMCLAPI_ORIGIN;
    let mirrorWasAvailable = sources.mirrorAvailable;
    const baseController = createMirrorAwareDownloadController({
      mode: sources.mode,
      sources: {
        get mirrorAvailable() { return sources.mirrorAvailable; },
        get mirrorCoolingDown() { return sources.mirrorCoolingDown; },
        recordMirrorFailure: (identity, reason, meta) => {
          sources.recordMirrorDownloadFailure(identity, reason, meta);
          // Mode-level switch signals (deduped in executePlan): circuit open / first fallback.
          if (sources.circuitOpened && mirrorWasAvailable) onSourceSwitch?.('circuit-open');
          else onSourceSwitch?.('fallback');
          mirrorWasAvailable = sources.mirrorAvailable;
        },
        recordMirrorRateLimit: (identity, meta) => {
          sources.recordMirrorRateLimit(identity, meta);
          mirrorWasAvailable = sources.mirrorAvailable;
        },
        recordMirrorSuccess: () => {
          sources.recordMirrorDownloadSuccess();
          mirrorWasAvailable = sources.mirrorAvailable;
        },
        recordOfficialFailure: (identity, reason, meta) =>
          sources.recordOfficialDownloadFailure(identity, reason, meta)
      }
    });
    const innerReport = baseController.report;
    const controller = {
      ...baseController,
      // Do not retry the same dead mirror URL on ttfb/stall — advanceUrl to official immediately.
      maxNoProgressRerolls: 0,
      report: (result: Parameters<NonNullable<typeof innerReport>>[0]) => {
        if (result.outcome === 'completed' && result.origin === mirrorOrigin) {
          markDownloadIdentityMirrorCompleted();
        }
        // Circuit skip → advanceUrl to official; count once as a real source switch.
        if (result.outcome === 'aborted' && result.abortReason === 'skip') {
          onSourceSwitch?.('skip');
        }
        innerReport?.(result);
      }
    };
    // Official fallback dispatches must jump the concurrency queue; otherwise advanceUrl→official
    // sits behind hundreds of still-pending mirror-first connects and delivers 0 bytes (pre-circuit gap).
    const priorityDispatcher = new OfficialFirstConcurrencyDispatcher(
      this.downloadOptions.dispatcher,
      () => INSTALL_DOWNLOAD_PARALLELISM,
      mirrorOrigin,
      // 429 cooldown → 0 slots; otherwise halved/ramped mirror concurrency.
      () => sources.rateLimiter.dispatchConcurrency,
      () => sources.rateLimiter.cooldownRemainingMs()
    );
    const runtime = createDefaultNodeInstallRuntime({
      ...this.downloadOptions,
      controller: controller as any,
      signal: runSignal,
      tracker: progressTracker,
      runJava,
      download: async (files) => {
        const results = await downloadMultiple({
          options: files.map((file) => ({
            url: file.urls,
            destination: file.path,
            expectedTotal: file.size
          })),
          signal: runSignal,
          tracker: progressTracker,
          dispatcher: priorityDispatcher,
          controller: controller as any,
          rangePolicy: this.downloadOptions.rangePolicy
        });
        const failures = results.filter((result: PromiseSettledResult<unknown>): result is PromiseRejectedResult => result.status === 'rejected');
        if (failures.length > 0) {
          throw new AggregateError(
            failures.map((failure) => failure.reason),
            'All urls failed to download'
          );
        }
      }
    });
    const innerDownload = runtime.download.bind(runtime);
    const innerChecksum = runtime.checksum.bind(runtime);
    const innerValidate = runtime.validate.bind(runtime);
    runtime.download = async (files) => {
      // Bound concurrency: do not openFd+queue every asset at once (main-loop starvation).
      // allSettled semantics preserved — siblings keep writing until each settles.
      const settled: PromiseSettledResult<void>[] = new Array(files.length);
      let cursor = 0;
      const workers = Array.from(
        { length: Math.min(INSTALL_DOWNLOAD_FILE_CONCURRENCY, Math.max(1, files.length)) },
        async () => {
          while (true) {
            const index = cursor++;
            if (index >= files.length) return;
            const file = files[index]!;
            try {
              // Stable official URL: CDN redirects must not inflate breaker identity.
              // Only mark hasMirrorCandidate when BMCLAPI is actually in this file's URL list.
              const hint = file.urls.find((url) => {
                try { return new URL(url).origin !== mirrorOrigin; } catch { return false; }
              }) ?? file.urls[0] ?? file.path;
              const hasMirrorCandidate = file.urls.some((url) => {
                try { return new URL(url).origin === mirrorOrigin; } catch { return false; }
              });
              let mirrorCompleted = false;
              try {
                const ran = await runWithDownloadIdentityHint(
                  hint,
                  () => downloadWithBmclapiRateLimitRetry({
                    mode: sources.mode,
                    mirrorOrigin,
                    urls: file.urls,
                    mirrorCoolingDown: () => sources.mirrorCoolingDown,
                    cooldownRemainingMs: () => sources.rateLimiter.cooldownRemainingMs(),
                    waitCooldown: (ms) => sources.rateLimiter.waitCooldown(ms),
                    isMirrorRateLimitedError: (error) => Boolean(extractMirrorRateLimitedError(error)),
                    download: async (urls) => innerDownload([{ ...file, urls }])
                  }),
                  { hasMirrorCandidate }
                );
                mirrorCompleted = ran.mirrorCompleted;
              } catch (error) {
                throw mapExhaustedDownloadError(error, { hasMirrorCandidate });
              }
              if (mirrorCompleted) {
                let verified = false;
                try {
                  if (file.checksum && /^[a-f0-9]+$/i.test(file.checksum.value)) {
                    const digest = await innerChecksum(file.path, file.checksum.algorithm);
                    verified = digest.toLowerCase() === file.checksum.value.toLowerCase();
                  } else if (file.validator) {
                    verified = await innerValidate(file.path, file.validator);
                  }
                } catch {
                  verified = false;
                }
                if (verified) {
                  sources.recordMirrorDownloadSuccess();
                } else if (file.checksum || file.validator) {
                  // Corrupt mirror body completed transport but failed verification — count toward the breaker.
                  sources.recordMirrorDownloadFailure(hint, 'checksum');
                }
              }
              settled[index] = { status: 'fulfilled', value: undefined };
            } catch (reason) {
              settled[index] = { status: 'rejected', reason };
            }
          }
        }
      );
      await Promise.all(workers);
      const rejected = settled.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (rejected.length === 1) throw rejected[0]!.reason;
      if (rejected.length > 1) {
        throw mapExhaustedDownloadError(new AggregateError(
          rejected.map((result) => result.reason),
          'All urls failed to download'
        ));
      }
    };
    return { runtime, progressTracker, priorityDispatcher };
  }
  private async executePlan<T>(
    run: (runtime: InstallRuntime, onEvent: (event: InstallEvent) => void, runSignal: AbortSignal) => Promise<T>,
    context: InstallationEngineContext,
    childTracker = createSpawnedChildTracker()
  ): Promise<T> {
    context.signal.throwIfAborted();
    const stallController = new AbortController();
    const runSignal = AbortSignal.any([context.signal, stallController.signal]);
    // Short idle watchdog: real received bytes, active Forge post-processing, or a
    // *bounded* number of source-switch resets. Same-source retries never count.
    // Hard no-bytes bound: ONLY real bytes / verified progress / post-processing —
    // source switches must never extend it (acceptance P2).
    const DOWNLOAD_STALL_MS = this.downloadStallMs;
    /** Independent byte backstop (acceptance P1): no new bytes for this long → fail,
     *  even if source-switch notices keep refreshing the short idle clock. */
    const DOWNLOAD_NO_BYTES_MS = DOWNLOAD_STALL_MS;
    const PROCESSOR_STALL_MS = this.processorStallMs;
    const MAX_SOURCE_SWITCH_STALL_RESETS = 3;
    const startedAt = Date.now();
    let lastActivityAt = startedAt;
    /** Wall clock of last *real* byte progress (or processor activity). */
    let lastByteActivityAt = startedAt;
    let postProcessingActive = 0;
    let stalled = false;
    let stallFromSources = false;
    let lastProgress = 0;
    let lastTotal = 0;
    let notedModeSwitch = false;
    let notedHalfOpen = false;
    let sourceSwitchStallResets = 0;
    const noteByteActivity = () => {
      const now = Date.now();
      lastActivityAt = now;
      lastByteActivityAt = now;
    };
    const noteProcessorActivity = () => {
      // Active Forge post-processing counts toward the hard bound (acceptance).
      noteByteActivity();
    };
    const onSourceSwitch = (kind: 'fallback' | 'circuit-open' | 'circuit-half-open' | 'skip') => {
      // First mode-level switch counts once; per-file same-source retries must not refresh the stall clock.
      if (kind === 'fallback' || kind === 'skip') {
        if (notedModeSwitch) return;
        notedModeSwitch = true;
      }
      if (kind === 'circuit-half-open') {
        if (notedHalfOpen) return;
        notedHalfOpen = true;
      }
      if (kind === 'circuit-open') {
        // New open window may half-open again later.
        notedHalfOpen = false;
        stallFromSources = true;
      }
      if (kind === 'fallback' || kind === 'skip') {
        stallFromSources = true;
      }
      // Bounded short-watchdog refresh only — never touches lastByteActivityAt.
      if (sourceSwitchStallResets >= MAX_SOURCE_SWITCH_STALL_RESETS) return;
      sourceSwitchStallResets += 1;
      lastActivityAt = Date.now();
    };
    const { runtime, progressTracker, priorityDispatcher } = this.createRuntime(context, childTracker, runSignal, onSourceSwitch);
    const leaveProcessor = () => { postProcessingActive = Math.max(0, postProcessingActive - 1); };
    const reportProgress = () => {
      const progress = Math.max(0, progressTracker.progress || 0);
      const total = Math.max(0, progressTracker.total || 0);
      if (progress !== lastProgress || total !== lastTotal) {
        const bytesAdvanced = progress > lastProgress;
        lastProgress = progress;
        lastTotal = total;
        // Only received bytes count — discovering totalBytes with 0 bytes must not refresh either clock.
        if (bytesAdvanced) noteByteActivity();
        context.progress(progress, total);
      }
    };
    let stalledDuringProcessor = false;
    const stallError = () => {
      // Forge/NeoForge processor stalls keep installation_stalled — never blame dual-source
      // download unavailability for a Java processor hang (Codex P2 / player-visible).
      if (stalledDuringProcessor || postProcessingActive > 0) {
        return installationError('installation_stalled', '加载器处理步骤长时间没有进展，已自动停止。请稍后重试。');
      }
      // Download-phase stall after mirror/official source failures → sources_unavailable.
      // Require no received bytes so a mid-transfer freeze keeps installation_stalled.
      if ((stallFromSources || context.sources?.circuitOpened) && lastProgress <= 0) {
        return sourcesUnavailableError();
      }
      return installationError('installation_stalled', '安装长时间没有任何进展，已自动停止。请检查网络连接后重试。');
    };
    const onEvent = (event: InstallEvent) => {
      // Do not treat every InstallEvent as activity — same-source download retries would
      // otherwise refresh the watchdog forever with zero bytes (bmclapi true-down stall).
      if (event.type === 'task-start' && event.task.type === 'java') {
        const id = event.task.id;
        if (id.includes(':processors') || event.task.metadata?.role === 'postProcessing') {
          postProcessingActive += 1;
          noteProcessorActivity();
        }
      }
      if ((event.type === 'task-end') && event.task.type === 'java') {
        const id = event.task.id;
        if (id.includes(':processors') || event.task.metadata?.role === 'postProcessing') {
          leaveProcessor();
          noteProcessorActivity();
        }
      }
      reportProgress();
    };
    // If downloadMultiple / the dispatcher ignores AbortSignal (queued forever,
    // or a body stall that never rejects), abort alone leaves executePlan hung
    // after clearInterval — acceptance flaky0.3 VOID-stall-incomplete. Race a
    // reject so the install ALWAYS surfaces stall/sources_unavailable.
    let forceStallReject: ((error: unknown) => void) | undefined;
    const forceStallPromise = new Promise<never>((_resolve, reject) => {
      forceStallReject = reject;
    });
    const watchdog = setInterval(() => {
      reportProgress();
      // Half-open after cooldown may refresh the *short* watchdog at most within the bound above.
      if (context.sources?.circuitOpened && context.sources.mirrorAvailable) {
        onSourceSwitch('circuit-half-open');
      }
      const limit = postProcessingActive > 0 ? PROCESSOR_STALL_MS : DOWNLOAD_STALL_MS;
      // Independent byte backstop: no real bytes for DOWNLOAD_NO_BYTES_MS (180s),
      // ignoring source-switch notice refreshes (acceptance P1).
      const hardNoBytesExceeded = postProcessingActive === 0 && Date.now() - lastByteActivityAt > DOWNLOAD_NO_BYTES_MS;
      const idleExceeded = Date.now() - lastActivityAt > limit;
      if (hardNoBytesExceeded || idleExceeded) {
        stalled = true;
        if (postProcessingActive > 0) stalledDuringProcessor = true;
        const error = stallError();
        stallController.abort(error);
        // Drain the HTTP wait queue so openFd waiters are not stuck behind abort-ignored actives.
        try { priorityDispatcher.abortQueued(error instanceof Error ? error : new Error(String(error))); } catch { /* ignore */ }
        forceStallReject?.(error);
        clearInterval(watchdog);
      }
    }, 5_000);

    // Keep a handle on the install promise so a force-reject cannot look
    // "confirmed stopped" while downloadMultiple / the workflow is still writing
    // (Codex P1: quarantine until the outstanding operation settles).
    const runPromise = run(runtime, onEvent, runSignal);
    try {
      const result = await Promise.race([runPromise, forceStallPromise]);
      context.signal.throwIfAborted();
      if (stallController.signal.aborted && stalled) {
        throw stallError();
      }
      return result;
    } catch (error) {
      if (runSignal.aborted) {
        let boundTimer: NodeJS.Timeout | undefined;
        const outcome = await Promise.race([
          (async (): Promise<'confirmed' | 'rejected'> => {
            try {
              await Promise.all([
                childTracker.waitForAllExited(),
                runPromise.then(() => undefined, () => undefined),
              ]);
              return 'confirmed';
            }
            catch { return 'rejected'; }
          })(),
          new Promise<'timeout'>((resolve) => { boundTimer = setTimeout(() => resolve('timeout'), this.cancelConfirmTimeoutMs); })
        ]);
        if (boundTimer) clearTimeout(boundTimer);
        if (outcome !== 'confirmed') {
          // Keep a handle on writers that ignored abort so resume can wait before
          // discarding the same staging path (Codex P1: quarantine until stopped).
          const lingeringWriters = Promise.all([
            runPromise.then(() => undefined, () => undefined),
            childTracker.waitForAllExited().catch(() => undefined),
          ]).then(() => undefined);
          const unconfirmedError = installationError('installation_cancel_unconfirmed', stalled
            ? '安装长时间没有任何进展，已自动停止；任务未能确认完全停止，不安全的暂存已隔离。请点「继续安装」丢弃暂存并重新安装。'
            : '安装任务未能确认已经停止，不安全的暂存已隔离。请点「继续安装」丢弃暂存并重新安装。');
          Object.defineProperty(unconfirmedError, 'lingeringWriters', {
            value: lingeringWriters,
            enumerable: false,
            configurable: true,
          });
          throw unconfirmedError;
        }
        if (stalled && !context.signal.aborted) {
          throw stallError();
        }
        context.signal.throwIfAborted();
      }
      throw error;
    } finally {
      clearInterval(watchdog);
      childTracker.close();
    }
  }


  private async runManifest(plan: InstallManifest, context: InstallationEngineContext): Promise<void> {
    const sources = sourcesFrom(context);
    const mirrored = mirrorManifest(plan, sources);
    await this.executePlan(async (runtime, onEvent, runSignal) => {
      await executeInstallManifest(mirrored, runtime, { signal: runSignal, onEvent });
    }, context);
  }

  private async runWorkflow<T>(
    workflow: { next(): Promise<{ done: false; plan: InstallManifest } | { done: true; result: T }> },
    context: InstallationEngineContext,
    childTracker?: SpawnedChildTracker
  ): Promise<T> {
    const sources = sourcesFrom(context);
    const originalNext = workflow.next.bind(workflow);
    workflow.next = async () => {
      const step = await originalNext();
      if (step.done) return step;
      return { done: false as const, plan: mirrorManifest(step.plan, sources) };
    };
    return this.executePlan(async (runtime, onEvent, runSignal) => {
      return executeInstallWorkflow(workflow, runtime, { signal: runSignal, onEvent });
    }, context, childTracker);
  }

  private async metadata(context: InstallationEngineContext): Promise<{ entry: any; data: any }> {
    const sources = sourcesFrom(context);
    const catalog = await versionManifest(context.signal, this.fetcher, sources);
    const entry = catalog.versions.find((version: any) => version?.id === context.request.minecraftVersion);
    if (!entry || typeof entry.url !== 'string') throw installationError('version_unavailable', '官方版本目录中没有所选 Minecraft 版本。');
    const entrySha1 = typeof entry.sha1 === 'string' ? entry.sha1.trim() : undefined;
    const data = await readJsonMaybeMirrored(entry.url, sources, context.signal, this.fetcher, 2 * 1024 * 1024, { expectedSha1: entrySha1, authenticatedOnly: true });
    if (data?.id !== context.request.minecraftVersion || !data.downloads?.client) throw installationError('invalid_version_metadata', 'Minecraft 版本元数据不完整。');
    return { entry, data };
  }

  async ensureJava(context: InstallationEngineContext): Promise<string> {
    const { data } = await this.metadata(context);
    const major = Number(data.javaVersion?.majorVersion ?? (context.request.minecraftVersion === '1.20.1' ? 17 : 8));
    if (context.request.javaPath) {
      const actual = await readJavaVersion(context.request.javaPath);
      if (actual.major !== major) throw installationError('needs_java', `所选实例需要 Java ${major}，请重新选择匹配的 Java 运行环境。`);
      return context.request.javaPath;
    }
    // Fast path: single Temurin JRE archive (Adoptium). On any failure, fall back to Mojang
    // multi-file java-runtime below — never modify foreign launcher installs.
    if (process.platform === 'win32' && process.arch === 'x64') {
      const emittedTemurin = new Set<string>();
      const emitStatus = (reason: 'temurin-download' | 'temurin-verify' | 'temurin-extract' | 'temurin-fallback') => {
        if (emittedTemurin.has(reason)) return;
        emittedTemurin.add(reason);
        context.sourceLog?.({
          at: new Date().toISOString(),
          file: 'temurin',
          category: 'java',
          source: 'official',
          event: 'status',
          reason
        });
      };
      try {
        emitStatus('temurin-download');
        const runtimeRoot = path.join(context.request.minecraftRoot, 'runtime');
        const installedTemurin = await installTemurinWindowsJre({
          major,
          destinationRoot: runtimeRoot,
          minecraftRoot: context.request.minecraftRoot,
          allowThirdPartyProxies: context.allowTemurinGithubProxies === true,
          fetcher: this.fetcher,
          signal: context.signal,
          onProgress: (message, bytes, totalBytes) => {
            if (message.includes('校验')) emitStatus('temurin-verify');
            else if (message.includes('解压')) emitStatus('temurin-extract');
            else emitStatus('temurin-download');
            if (typeof bytes === 'number' && typeof totalBytes === 'number') {
              context.progress(bytes, totalBytes);
            }
          }
        });
        const installed = await readJavaVersion(installedTemurin.javaPath).catch(() => undefined);
        if (installed && installed.major === major) {
          // Clear transient Temurin status so later steps do not keep "正在解压…".
          context.sourceLog?.({
            at: new Date().toISOString(),
            file: 'temurin',
            category: 'java',
            source: 'official',
            event: 'verified',
            reason: 'checksum'
          });
          return installedTemurin.javaPath;
        }
        // Major mismatch after extract: remove tree + markers so no temurin-jre-N with wrong JRE remains (P2-1).
        await rm(installedTemurin.destination, { recursive: true, force: true }).catch(() => undefined);
        throw installationError('needs_java', `Temurin Java 版本不匹配（需要 ${major}，实际 ${installed?.major ?? '未知'}）。`);
      } catch (error) {
        context.signal.throwIfAborted();
        const code = temurinFallbackErrorCode(error);
        const detailRaw = error instanceof Error ? error.message : String(error);
        const detail = scrubTemurinFallbackDetail(detailRaw);
context.sourceLog?.({
          at: new Date().toISOString(),
          file: 'temurin',
          category: 'java',
          source: 'official',
          event: 'status',
          reason: 'temurin-fallback',
          errorCode: code,
          detail
        });
        // Continue into Mojang java-runtime workflow.
      }
    }
    const component = data.javaVersion?.component ?? ({ 8: 'jre-legacy', 16: 'java-runtime-alpha', 17: 'java-runtime-gamma', 21: 'java-runtime-delta' } as Record<number, string>)[major];
    if (process.platform !== 'win32' || typeof component !== 'string' || !/^[a-z][a-z0-9-]{0,79}$/.test(component)) throw installationError('needs_java', '未能自动准备匹配的 Java，请选择本机 Java 可执行文件后重试。');
    const sources = sourcesFrom(context);
    const javaCatalogUrl = 'https://launchermeta.mojang.com/v1/products/java-runtime/2ec0cc96c44e5a76b9c8b7c39df7210883d12871/all.json';
    const platform = process.arch === 'arm64' ? 'windows-arm64' : process.arch === 'ia32' ? 'windows-x86' : 'windows-x64';
    const loadJavaCatalog = async (candidate: string) => {
      const text = await fetchText(candidate, context.signal, this.fetcher);
      const index = parseCatalogJson(text, 'Java 运行库目录格式无效。');
      assertJavaRuntimeCatalog(index, platform, component);
      return index;
    };
    let index: any;
    try {
      index = sources.enabled
        ? await sources.read(javaCatalogUrl, 'java', loadJavaCatalog, context.signal)
        : await loadJavaCatalog(checkedUrl(javaCatalogUrl));
    } catch (error) {
      if (hasCode(error, 'sources_unavailable') || hasCode(error, 'official_source_unavailable')) throw error;
      if (!sources.enabled && isNetworkTransportError(error)) throw officialSourceUnavailableError();
      throw installationError(
        'needs_java',
        sources.enabled
          ? '无法获取匹配的 Java 运行库目录（官方源可能不可用）。请检查网络后重试，或手动选择本机 Java。'
          : '官方运行库目录没有当前平台的匹配 Java，请手动选择 Java。'
      );
    }
    const target = index?.[platform]?.[component]?.[0] as JavaRuntimeTarget | undefined;
    if (!target?.manifest?.url) {
      throw installationError(
        'needs_java',
        sources.enabled
          ? '无法获取匹配的 Java 运行库目录（官方源可能不可用）。请检查网络后重试，或手动选择本机 Java。'
          : '官方运行库目录没有当前平台的匹配 Java，请手动选择 Java。'
      );
    }
    const catalogManifestSha1 = typeof target.manifest.sha1 === 'string' ? target.manifest.sha1.trim() : undefined;
    checkedUrl(target.manifest.url, sources.mirrorAvailable);

    const parseAndValidateManifest = (text: string, expectSha1?: string): any => {
      if (expectSha1 && /^[a-f0-9]{40}$/i.test(expectSha1)) {
        const digest = createHash('sha1').update(text, 'utf8').digest('hex');
        if (digest !== expectSha1.toLowerCase()) {
          throw installationError('invalid_runtime', 'Java 运行库元数据校验失败。');
        }
      }
      let value: any;
      try { value = JSON.parse(text); } catch { throw installationError('invalid_metadata', '官方元数据无法解析，请稍后重试。'); }
      if (!value?.files || typeof value.files !== 'object' || Object.keys(value.files).length > 30_000) {
        throw installationError('invalid_runtime', 'Java 运行库元数据格式无效。');
      }
      for (const [name, entry] of Object.entries(value.files) as Array<[string, any]>) {
        if (path.isAbsolute(name) || name.includes('\\') || name.split('/').some((part) => part === '..' || part.includes(':'))) {
          throw installationError('invalid_runtime', 'Java 运行库包含不安全路径或链接。');
        }
        if (!['directory', 'file'].includes(entry?.type)) throw installationError('invalid_runtime', 'Java 运行库包含不安全路径或链接。');
        if (entry.type === 'file') {
          const raw = entry.downloads?.raw;
          if (!raw || !/^[a-f0-9]{40}$/i.test(raw.sha1 ?? '') || !Number.isSafeInteger(raw.size) || raw.size < 0 || raw.size > 1024 ** 3) {
            throw installationError('invalid_runtime', 'Java 运行库文件校验信息无效。');
          }
          checkedUrl(raw.url);
        }
      }
      return value;
    };

    // Fetch once, validate paths/URLs, then pin SHA-1+size of those exact bytes onto the workflow target
    // so XMCL's second download cannot accept a different (e.g. path-traversal) JSON body.
    let manifestText: string;
    let manifestSourceUrl = target.manifest.url;
    try {
      if (sources.enabled) {
        manifestText = await sources.read(target.manifest.url, 'java', async (candidate) => {
          manifestSourceUrl = candidate;
          const text = await fetchText(candidate, context.signal, this.fetcher, 4 * 1024 * 1024);
          // Prefer catalog SHA when it matches. Structure-only retry is BMCLAPI-only:
          // an official checksum mismatch must fall through or reject, never become trusted.
          try {
            parseAndValidateManifest(text, catalogManifestSha1);
            return text;
          } catch (first) {
            if (!catalogManifestSha1) throw first;
            let mirrorCandidate = false;
            try { mirrorCandidate = new URL(candidate).origin === BMCLAPI_ORIGIN; } catch { mirrorCandidate = false; }
            if (!mirrorCandidate) throw first;
            parseAndValidateManifest(text); // structure only
            return text;
          }
        }, context.signal);
      } else {
        manifestSourceUrl = checkedUrl(target.manifest.url);
        manifestText = await fetchText(manifestSourceUrl, context.signal, this.fetcher, 4 * 1024 * 1024);
        parseAndValidateManifest(manifestText, catalogManifestSha1);
      }
    } catch (error) {
      if (hasCode(error, 'sources_unavailable') || hasCode(error, 'official_source_unavailable')) throw error;
      if (!sources.enabled && isNetworkTransportError(error)) throw officialSourceUnavailableError();
      if (error && typeof error === 'object' && 'code' in error) throw error;
      throw installationError('needs_java', '无法获取 Java 运行库元数据，请检查网络后重试，或手动选择本机 Java。');
    }
    const manifest = parseAndValidateManifest(manifestText); // already validated; re-parse for value
    const pinnedSha1 = createHash('sha1').update(manifestText, 'utf8').digest('hex');
    const pinnedSize = Buffer.byteLength(manifestText, 'utf8');
    const pinnedTarget: JavaRuntimeTarget = {
      ...target,
      manifest: { ...target.manifest, sha1: pinnedSha1, size: pinnedSize }
    };
    const runtimeVersion = String(target.version?.name ?? '').replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 100);
    if (!runtimeVersion) throw installationError('invalid_runtime', 'Java 运行库缺少版本标识。');
    const destination = path.join(context.request.minecraftRoot, 'runtime', `${component}-${runtimeVersion}`);
    const manifestFiles: Record<string, { sha1: string }> = {};
    for (const [name, entry] of Object.entries(manifest.files) as Array<[string, any]>) {
      if (entry?.type === 'file' && entry.downloads?.raw?.sha1) manifestFiles[name] = { sha1: String(entry.downloads.raw.sha1) };
    }
    // Interrupted / hard-killed installs leave a marker so resume can wipe partial
    // bytes safely. Completed installs remove it — user-owned trees without a
    // marker still hit runtime_conflict on SHA mismatch.
    const runtimeInstallMarker = path.join(destination, '.companion-java-install');
    // Validate destination + ancestors (lstat, no follow) BEFORE any recursive rm so a
    // junctioned runtime/ parent cannot redirect cleanup into an external tree (Codex P1).
    await assertRuntimePathUnlinked(destination, context.request.minecraftRoot);
    // A prior unconfirmed Java install may still own writers on this shared path;
    // wait/refuse before marker wipe so a new instance cannot delete them (Codex P1).
    await awaitRuntimeWriterQuarantine(destination);
    const hadIncompleteMarker = await exists(runtimeInstallMarker);
    if (hadIncompleteMarker) {
      await rm(destination, { recursive: true, force: true });
    }
    await guardExistingRuntime(destination, manifestFiles);
    if (this.sourceFaultMode === 'java-manifest:tamper') {
      // Second read through the faulting fetch must not match the pinned digest.
      const verifyResponse = await this.fetcher(manifestSourceUrl, { headers: { 'User-Agent': userAgent } });
      const verifyText = await verifyResponse.text();
      const verifyDigest = createHash('sha1').update(verifyText, 'utf8').digest('hex');
      if (verifyDigest !== pinnedSha1) {
        throw installationError('invalid_runtime', 'Java 运行库元数据校验失败。');
      }
    }
    // Reuse the already-validated bytes. Pinning a mirror-specific digest then re-fetching
    // the same URL list can fail when the mirror dies (official bytes won't match the pin).
    const manifestPath = path.join(destination, 'manifest.json');
    // Only mark disposable when this attempt created/replaced the tree. Reused
    // checksum-valid runtimes must not be wiped on a later interrupted retry (Codex P1).
    const destinationExisted = Boolean(await statOrMissing(destination));
    await safeDirectory(destination, true);
    if (!destinationExisted || hadIncompleteMarker) {
      await writeFile(runtimeInstallMarker, '1', 'utf8');
    }
    const stagedManifest = `${manifestPath}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(stagedManifest, manifestText, 'utf8');
    await rename(stagedManifest, manifestPath);
    try {
      await this.runWorkflow(createJavaRuntimeInstallWorkflow({ target: pinnedTarget, destination }), context);
    } catch (error) {
      const lingering = error && typeof error === 'object' && 'lingeringWriters' in error
        ? (error as { lingeringWriters?: Promise<void> }).lingeringWriters
        : undefined;
      if (lingering) noteRuntimeWriterQuarantine(destination, lingering);
      throw error;
    }
    const javaPath = path.join(destination, 'bin', 'java.exe');
    const installed = await readJavaVersion(javaPath).catch(() => undefined);
    if (!installed) throw installationError('needs_java', '自动准备的 Java 无法启动（可能与安装路径过长有关），请手动选择本机 Java 后重试。');
    if (installed.major !== major) throw installationError('needs_java', '下载的 Java 运行环境版本不匹配，请手动选择 Java。');
    await rm(runtimeInstallMarker, { force: true }).catch(() => undefined);
    return javaPath;
  }

  async installMinecraft(context: InstallationEngineContext): Promise<void> {
    const { entry } = await this.metadata(context);
    const folder = MinecraftFolder.from(context.stagingRoot);
    const versionMeta = { id: context.request.minecraftVersion, url: checkedUrl(entry.url) };
    const jsonFile = resolveMinecraftVersionJsonInstallFile(versionMeta, folder, { signal: context.signal });
    const entrySha1 = typeof entry.sha1 === 'string' ? entry.sha1.trim() : '';
    const versionJson: InstallFile = /^[a-f0-9]{40}$/i.test(entrySha1)
      ? { ...jsonFile, checksum: { algorithm: 'sha1', value: entrySha1.toLowerCase() } }
      : jsonFile;
    await this.runManifest({
      schemaVersion: 1,
      tasks: [{ id: 'minecraft-version-json', type: 'files', files: [versionJson] }]
    }, context);
    const resolved = await Version.parse(context.stagingRoot, context.request.minecraftVersion);
    const jarFile = resolveMinecraftJarInstallFile(resolved, { signal: context.signal });
    if (jarFile) {
      await this.runManifest({
        schemaVersion: 1,
        tasks: [{ id: 'minecraft-client-jar', type: 'files', files: [jarFile] }]
      }, context);
    }
    if (context.request.loader === 'vanilla' && context.request.instanceId !== context.request.minecraftVersion) {
      const directory = path.join(context.stagingRoot, 'versions', context.request.instanceId);
      await safeDirectory(directory, true);
      await atomicJson(path.join(directory, `${context.request.instanceId}.json`), {
        id: context.request.instanceId, clientVersion: context.request.minecraftVersion, inheritsFrom: context.request.minecraftVersion,
        time: new Date().toISOString(), releaseTime: entry.releaseTime, type: entry.type, arguments: { game: [], jvm: [] }
      });
    }
  }

  async installLoader(context: InstallationEngineContext): Promise<void> {
    if (context.request.loader === 'vanilla') return;
    const sources = sourcesFrom(context);
    const folder = MinecraftFolder.from(context.stagingRoot);
    if (context.request.loader === 'forge') {
      const artifactVersion = resolveForgeArtifactVersion(context.request.minecraftVersion, context.request.loaderVersion!);
      const url = `https://maven.minecraftforge.net/net/minecraftforge/forge/${artifactVersion}/forge-${artifactVersion}-installer.jar`;
      const sha1 = (await fetchText(`${url}.sha1`, context.signal, this.fetcher, 1024)).trim();
      if (!/^[a-f0-9]{40}$/i.test(sha1)) throw installationError('invalid_forge_checksum', 'Forge 安装器校验信息无效。');
      const installerPath = folder.getLibraryByPath(`net/minecraftforge/forge/${artifactVersion}/forge-${artifactVersion}-installer.jar`);
      const installer: InstallFile = {
        path: installerPath,
        urls: withMirrorUrls([url], sources),
        checksum: { algorithm: 'sha1', value: sha1 },
        validator: 'zip'
      };
      const tracker = createSpawnedChildTracker();
      const result = await this.runWorkflow(createModernForgeInstallWorkflow({
        id: 'forge',
        minecraft: folder,
        minecraftVersion: context.request.minecraftVersion,
        installer,
        artifactVersion,
        java: context.javaPath!,
        installOptions: {
          mavenHost: sources.mirrorAvailable ? [`${BMCLAPI_ORIGIN}/maven`, 'https://maven.minecraftforge.net'] : ['https://maven.minecraftforge.net'],
          libraryHost: (library) => libraryUrls(library, sources),
          signal: context.signal
        },
        postprocessMetadata: { role: 'postProcessing' }
      }), context, tracker);
      await this.adoptForgeProfile(context, result.version);
    } else if (context.request.loader === 'neoforge') {
      const project = resolveNeoForgeMavenProject(context.request.minecraftVersion);
      const artifact = resolveNeoForgeArtifactVersion(context.request.minecraftVersion, context.request.loaderVersion!);
      const url = `https://maven.neoforged.net/releases/net/neoforged/${project}/${artifact}/${project}-${artifact}-installer.jar`;
      const sha1 = (await fetchText(`${url}.sha1`, context.signal, this.fetcher, 1024)).trim();
      if (!/^[a-f0-9]{40}$/i.test(sha1)) throw installationError('invalid_neoforge_checksum', 'NeoForge 安装器校验信息无效。');
      const installerPath = folder.getLibraryByPath(`net/neoforged/${project}/${artifact}/${project}-${artifact}-installer.jar`);
      const installer: InstallFile = {
        path: installerPath,
        urls: withMirrorUrls([url], sources),
        checksum: { algorithm: 'sha1', value: sha1 },
        validator: 'zip'
      };
      const tracker = createSpawnedChildTracker();
      const result = await this.runWorkflow(createModernForgeInstallWorkflow({
        id: 'neoforge',
        minecraft: folder,
        minecraftVersion: context.request.minecraftVersion,
        installer,
        artifactVersion: artifact,
        java: context.javaPath!,
        installOptions: {
          mavenHost: sources.mirrorAvailable ? [`${BMCLAPI_ORIGIN}/maven`, 'https://maven.neoforged.net/releases'] : ['https://maven.neoforged.net/releases'],
          libraryHost: (library) => libraryUrls(library, sources),
          signal: context.signal
        },
        postprocessMetadata: { role: 'postProcessing' }
      }), context, tracker);
      await this.adoptForgeProfile(context, result.version, false);
    } else if (context.request.loader === 'fabric') {
      const officialProfile = `https://meta.fabricmc.net/v2/versions/loader/${encodeURIComponent(context.request.minecraftVersion)}/${encodeURIComponent(context.request.loaderVersion!)}/profile/json`;
      const installedId = await this.runWorkflow(createFabricInstallWorkflow({
        minecraftVersion: context.request.minecraftVersion,
        version: context.request.loaderVersion!,
        minecraft: folder,
        versionId: context.request.instanceId,
        inheritsFrom: context.request.minecraftVersion,
        signal: context.signal,
        profileUrls: sources.urls([officialProfile], 'fabric')
      }), context);
      if (installedId !== context.request.instanceId) {
        await this.adoptForgeProfile(context, installedId, false);
      }
    } else if (context.request.loader === 'quilt') {
      const officialProfile = `https://meta.quiltmc.org/v3/versions/loader/${encodeURIComponent(context.request.minecraftVersion)}/${encodeURIComponent(context.request.loaderVersion!)}/profile/json`;
      const installedId = await this.runWorkflow(createQuiltInstallWorkflow({
        minecraftVersion: context.request.minecraftVersion,
        version: context.request.loaderVersion!,
        minecraft: folder,
        versionId: context.request.instanceId,
        inheritsFrom: context.request.minecraftVersion,
        signal: context.signal,
        profileUrls: sources.urls([officialProfile], 'quilt')
      }), context);
      if (installedId !== context.request.instanceId) {
        await this.adoptForgeProfile(context, installedId, false);
      }
    } else {
      throw installationError('unsupported_loader', '该加载器尚未支持安装。');
    }
    context.signal.throwIfAborted();
    const target = path.join(context.stagingRoot, 'versions', context.request.instanceId, `${context.request.instanceId}.json`);
    const metadata = await readBoundedJson(target, 2 * 1024 * 1024) as Record<string, unknown>;
    await writeFile(target, `${JSON.stringify({ ...metadata, clientVersion: context.request.minecraftVersion }, null, 2)}\n`, 'utf8');
  }

  private async adoptForgeProfile(context: InstallationEngineContext, installedId: string, expectForgeId = true): Promise<void> {
    const expectedId = `${context.request.minecraftVersion}-forge-${context.request.loaderVersion}`;
    if (expectForgeId && installedId !== expectedId) throw installationError('invalid_forge_profile', 'Forge 安装输出的版本标识与所选版本不一致。');
    if (!expectForgeId && (!installedId || installedId.includes('/') || installedId.includes('\\') || installedId !== path.basename(installedId))) {
      throw installationError('invalid_forge_profile', '加载器安装输出的版本标识无效。');
    }
    const versions = path.resolve(context.stagingRoot, 'versions');
    const source = path.resolve(versions, installedId);
    const destination = path.resolve(versions, context.request.instanceId);
    if (!inside(versions, source) || !inside(versions, destination)) throw installationError('invalid_forge_profile', 'Forge 安装输出目录无效。');
    await safeDirectory(source);
    const original = path.join(source, `${installedId}.json`);
    const metadata = await readBoundedJson(original, 2 * 1024 * 1024) as Record<string, unknown>;
    if (metadata.id !== installedId || metadata.inheritsFrom !== context.request.minecraftVersion) throw installationError('invalid_forge_profile', 'Forge 安装输出的继承版本与所选版本不一致。');
    context.signal.throwIfAborted();
    if (source !== destination) {
      if (await exists(destination)) {
        await safeDirectory(destination);
        await rm(destination, { recursive: true, force: true });
      }
      await rename(original, path.join(source, `${context.request.instanceId}.json`));
      await rename(source, destination);
    }
    await atomicJson(path.join(destination, `${context.request.instanceId}.json`), { ...metadata, id: context.request.instanceId });
  }

  async installDependencies(context: InstallationEngineContext): Promise<void> {
    const sources = sourcesFrom(context);
    const folder = MinecraftFolder.from(context.stagingRoot);
    const version = await Version.parse(context.stagingRoot, context.request.instanceId);
    const libraryOptions = { libraryHost: (library: ResolvedLibrary) => libraryUrls(library, sources), signal: context.signal };
    const libraries = resolveLibraryInstallFiles(version.libraries, folder, libraryOptions);
    // Asset object resolution reads assets/indexes/<id>.json from disk — it does not
    // download through fetch. Run the metadata manifest first so the index exists.
    const mirroredFetch: InstallationFetch = async (input, init) => {
      const official = String(input);
      return sources.read(official, metadataCategory(official), async (candidate) => {
        const res = await this.fetcher(checkedUrl(candidate, true), init);
        if (!res.ok) {
          await discardResponseBody(res.body);
          const err = installationError(
            'catalog_unavailable',
            '无法读取版本目录，请检查网络后重试；也可稍后重试或切换下载源。'
          ) as Error & { statusCode?: number; retryAfter?: string };
          err.statusCode = res.status;
          const retryAfter = res.headers?.get?.('retry-after');
          if (retryAfter) err.retryAfter = retryAfter;
          throw err;
        }
        return res;
      }, context.signal);
    };
    const assetMeta = resolveAssetMetadataInstallManifest(version, folder, { abortSignal: context.signal, fetch: mirroredFetch });
    await this.runManifest({
      schemaVersion: 1,
      tasks: [
        ...assetMeta.tasks,
        { id: 'libraries', type: 'files', files: libraries }
      ]
    }, context);
    const assetObjects = await resolveAssetObjectInstallFiles(version, folder, { abortSignal: context.signal, fetch: mirroredFetch });
    await this.runManifest({
      schemaVersion: 1,
      tasks: [{ id: 'asset-objects', type: 'files', files: assetObjects }]
    }, context);
  }

  async prepareNatives(context: InstallationEngineContext): Promise<void> {
    const version = await Version.parse(context.stagingRoot, context.request.instanceId);
    context.signal.throwIfAborted();
    const folder = MinecraftFolder.from(context.stagingRoot);
    const option = {
      gamePath: path.join(context.stagingRoot, 'versions', context.request.instanceId),
      resourcePath: context.stagingRoot,
      version,
      javaPath: context.javaPath!,
      nativeRoot: path.join(context.stagingRoot, 'versions', context.request.instanceId, 'natives')
    };
    await LaunchPrecheck.checkVersion(folder, version, option);
    await LaunchPrecheck.checkLibraries(folder, version, option);
    await LaunchPrecheck.checkNatives(folder, version, option);
    context.signal.throwIfAborted();
  }
}


