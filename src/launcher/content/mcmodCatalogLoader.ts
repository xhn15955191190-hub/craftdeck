import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ContentError } from './contentHttp.js';
import {
  emptyMcmodCatalog,
  mergeMcmodCatalog,
  parseMcmodCatalogLines,
  type McmodCatalog
} from './mcmodCatalog.js';
import {
  MCMOD_MOD_FIXTURE_TEXT,
  MCMOD_MODPACK_FIXTURE_TEXT,
  MCMOD_RESOURCEPACK_FIXTURE_TEXT,
  MCMOD_SHADER_FIXTURE_TEXT
} from './mcmodCatalogFixtures.js';

/** HMCL-published assets attributed to mcmod.cn (read-only; not HTML scraping). */
export const MCMOD_HMCL_MOD_DATA_URL =
  'https://raw.githubusercontent.com/HMCL-dev/HMCL/285e361a/HMCL/src/main/resources/assets/mod_data.txt';
export const MCMOD_HMCL_MODPACK_DATA_URL =
  'https://raw.githubusercontent.com/HMCL-dev/HMCL/285e361a/HMCL/src/main/resources/assets/modpack_data.txt';
export const MCMOD_HMCL_MOD_DATA_URLS = [
  'https://fastly.jsdelivr.net/gh/HMCL-dev/HMCL@285e361a/HMCL/src/main/resources/assets/mod_data.txt',
  'https://cdn.jsdelivr.net/gh/HMCL-dev/HMCL@285e361a/HMCL/src/main/resources/assets/mod_data.txt',
  MCMOD_HMCL_MOD_DATA_URL
] as const;
export const MCMOD_HMCL_MODPACK_DATA_URLS = [
  'https://fastly.jsdelivr.net/gh/HMCL-dev/HMCL@285e361a/HMCL/src/main/resources/assets/modpack_data.txt',
  'https://cdn.jsdelivr.net/gh/HMCL-dev/HMCL@285e361a/HMCL/src/main/resources/assets/modpack_data.txt',
  MCMOD_HMCL_MODPACK_DATA_URL
] as const;

const FIXTURE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data');

export async function loadBundledMcmodFixtures(): Promise<McmodCatalog> {
  // Prefer embedded text (survives tsc → dist-desktop). Fall back to neighboring files for source-tree runs.
  let modsText = MCMOD_MOD_FIXTURE_TEXT;
  let packsText = MCMOD_MODPACK_FIXTURE_TEXT;
  try {
    if (!modsText.trim() || !packsText.trim()) {
      const [modsFile, packsFile] = await Promise.all([
        fs.readFile(path.join(FIXTURE_DIR, 'mcmod-mod-fixture.txt'), 'utf8'),
        fs.readFile(path.join(FIXTURE_DIR, 'mcmod-modpack-fixture.txt'), 'utf8')
      ]);
      modsText = modsFile;
      packsText = packsFile;
    }
  } catch {
    // embedded fixtures already assigned
  }
  return {
    mods: parseMcmodCatalogLines(modsText, 'mod'),
    modpacks: parseMcmodCatalogLines(packsText, 'modpack'),
    shaders: parseMcmodCatalogLines(MCMOD_SHADER_FIXTURE_TEXT, 'shader'),
    resourcepacks: parseMcmodCatalogLines(MCMOD_RESOURCEPACK_FIXTURE_TEXT, 'resourcepack')
  };
}

export type McmodCatalogLoadOptions = {
  cacheDirectory?: string;
  fetch?: typeof fetch;
  /** When true, skip network and only use fixtures / existing cache. */
  offline?: boolean;
  signal?: AbortSignal;
};

/**
 * Prefer a cached HMCL catalog under cacheDirectory; otherwise keep the small
 * bundled fixture so Chinese search still works offline. Network failures do
 * not throw when a fixture/cache is available — callers that require a full
 * catalog can inspect `source`.
 */
export async function loadMcmodCatalog(options: McmodCatalogLoadOptions = {}): Promise<{
  catalog: McmodCatalog;
  source: 'cache' | 'fixture' | 'network';
}> {
  const fixture = await loadBundledMcmodFixtures().catch(() => emptyMcmodCatalog());
  const cacheDir = options.cacheDirectory ? path.resolve(options.cacheDirectory) : undefined;
  if (cacheDir) {
    const cached = await readCachedCatalog(cacheDir).catch(() => undefined);
    if (cached && (cached.mods.length || cached.modpacks.length)) {
      return { catalog: mergeMcmodCatalog(fixture, cached), source: 'cache' };
    }
  }
  if (options.offline || !cacheDir) {
    if (!fixture.mods.length && !fixture.modpacks.length) {
      throw new ContentError('mcmod_catalog_unavailable', 'MC百科中文名目录不可用，请稍后重试或改用英文关键词搜索。');
    }
    return { catalog: fixture, source: 'fixture' };
  }
  try {
    const remote = await fetchHmclCatalog({
      fetch: options.fetch ?? fetch,
      signal: options.signal,
      cacheDirectory: cacheDir
    });
    return { catalog: mergeMcmodCatalog(fixture, remote), source: 'network' };
  } catch (error) {
    if (fixture.mods.length || fixture.modpacks.length) {
      return { catalog: fixture, source: 'fixture' };
    }
    if (error instanceof ContentError) throw error;
    throw new ContentError('mcmod_catalog_unavailable', '无法更新 MC百科中文名目录，请检查网络后重试，或改用英文关键词搜索。');
  }
}

async function readCachedCatalog(cacheDirectory: string): Promise<McmodCatalog> {
  const [modsText, packsText] = await Promise.all([
    fs.readFile(path.join(cacheDirectory, 'mcmod-mod_data.txt'), 'utf8'),
    fs.readFile(path.join(cacheDirectory, 'mcmod-modpack_data.txt'), 'utf8')
  ]);
  return {
    mods: parseMcmodCatalogLines(modsText, 'mod'),
    modpacks: parseMcmodCatalogLines(packsText, 'modpack'),
    shaders: parseMcmodCatalogLines(MCMOD_SHADER_FIXTURE_TEXT, 'shader'),
    resourcepacks: parseMcmodCatalogLines(MCMOD_RESOURCEPACK_FIXTURE_TEXT, 'resourcepack')
  };
}

async function fetchHmclCatalog(options: {
  fetch: typeof fetch;
  signal?: AbortSignal;
  cacheDirectory: string;
}): Promise<McmodCatalog> {
  const [modsText, packsText] = await Promise.all([
    fetchFirstAvailableText(options.fetch, MCMOD_HMCL_MOD_DATA_URLS, options.signal),
    fetchFirstAvailableText(options.fetch, MCMOD_HMCL_MODPACK_DATA_URLS, options.signal)
  ]);
  await fs.mkdir(options.cacheDirectory, { recursive: true });
  await Promise.all([
    fs.writeFile(path.join(options.cacheDirectory, 'mcmod-mod_data.txt'), modsText, 'utf8'),
    fs.writeFile(path.join(options.cacheDirectory, 'mcmod-modpack_data.txt'), packsText, 'utf8')
  ]);
  return {
    mods: parseMcmodCatalogLines(modsText, 'mod'),
    modpacks: parseMcmodCatalogLines(packsText, 'modpack'),
    shaders: parseMcmodCatalogLines(MCMOD_SHADER_FIXTURE_TEXT, 'shader'),
    resourcepacks: parseMcmodCatalogLines(MCMOD_RESOURCEPACK_FIXTURE_TEXT, 'resourcepack')
  };
}

async function fetchFirstAvailableText(
  fetcher: typeof fetch,
  urls: readonly string[],
  signal?: AbortSignal
): Promise<string> {
  let lastError: unknown;
  for (const url of urls) {
    signal?.throwIfAborted();
    try {
      return await fetchText(fetcher, url, signal);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new ContentError('mcmod_catalog_unavailable', '无法连接 MC百科中文名目录源，请检查网络后重试。');
}

async function fetchText(fetcher: typeof fetch, url: string, signal?: AbortSignal): Promise<string> {
  const timeout = AbortSignal.timeout(4_500);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetcher(url, { signal: combined, headers: { Accept: 'text/plain' } });
  } catch {
    throw new ContentError('mcmod_catalog_unavailable', '无法连接 MC百科中文名目录源，请检查网络后重试。');
  }
  if (!response.ok) {
    throw new ContentError('mcmod_catalog_unavailable', 'MC百科中文名目录源暂时不可用，请稍后重试或改用英文关键词。');
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > 8 * 1024 * 1024) {
    throw new ContentError('mcmod_catalog_unavailable', 'MC百科中文名目录过大，已停止加载。');
  }
  return text;
}
