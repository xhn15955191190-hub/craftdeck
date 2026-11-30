import { MirrorRateLimiter, type MirrorRateLimiterOptions } from '../installation/mirrorRateLimit.js';
import { resolveMcimOrigin } from './contentMcimTestBase.js';

export const MCIM_HOST = 'mod.mcimirror.top';
export const MCIM_FILE_ORIGIN = `https://${MCIM_HOST}`;

const FORGECDN_FILE_HOSTS = new Set([
  'edge.forgecdn.net',
  'mediafilez.forgecdn.net',
  'media.forgecdn.net',
  'mediafiles.forgecdn.net'
]);

/**
 * Map an official Modrinth/CurseForge CDN file URL onto MCIM's file mirror.
 * cdn.modrinth.com → mod.mcimirror.top (/data/...); forgecdn hosts → mod.mcimirror.top (/files/...).
 */
export function mcimContentFileUrl(officialUrl: string): string | undefined {
  let url: URL;
  try { url = new URL(officialUrl); } catch { return undefined; }
  if (url.protocol !== 'https:') return undefined;
  const host = url.hostname.toLowerCase();
  const origin = resolveMcimOrigin();
  let originUrl: URL;
  try { originUrl = new URL(origin); } catch { return undefined; }
  // Already on the active MCIM origin (production host or test base) — do not rewrite again.
  if (host === originUrl.hostname.toLowerCase()) return undefined;
  if (host === MCIM_HOST && originUrl.hostname.toLowerCase() === MCIM_HOST) return undefined;
  let pathname: string | undefined;
  if (host === 'cdn.modrinth.com') {
    if (!url.pathname.startsWith('/data/')) return undefined;
    pathname = url.pathname;
  } else if (FORGECDN_FILE_HOSTS.has(host)) {
    if (!url.pathname.startsWith('/files/')) return undefined;
    pathname = url.pathname;
  } else {
    return undefined;
  }
  originUrl.pathname = pathname;
  originUrl.search = url.search;
  originUrl.hash = '';
  return originUrl.toString();
}

let mcimFileRateLimiter = new MirrorRateLimiter();

export function getMcimFileRateLimiter(): MirrorRateLimiter {
  return mcimFileRateLimiter;
}

export function resetMcimFileRateLimiterForTests(options: MirrorRateLimiterOptions = {}): MirrorRateLimiter {
  mcimFileRateLimiter = new MirrorRateLimiter(options);
  return mcimFileRateLimiter;
}