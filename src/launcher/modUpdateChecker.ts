import { listInstanceMods, type InstanceModInfo } from './modManager.js';
import { hashContentFile } from './content/contentHttp.js';
import type { ContentProviderClient } from './content/contentProviders.js';
import type { ContentVersion, ContentVersionsRequest } from '../desktop/launcherContentSchemas.js';
import { runWithConcurrency } from './resumableHttpDownload.js';

export interface IdentifiedMod {
  fileName: string;
  enabled: boolean;
  projectId: string;
  projectTitle: string;
  installedVersionId: string;
  installedVersion: string;
}

export interface ModUpdateFinding extends IdentifiedMod {
  latestVersionId: string;
  latestVersion: string;
}

export interface ModUpdateCheckResult {
  /** Mods whose exact published version could be identified by file hash. */
  identified: IdentifiedMod[];
  /** Identified mods with a newer compatible version available. */
  updates: ModUpdateFinding[];
  /** File names whose hash matched nothing on Modrinth (private/hand-built jars, other sources). */
  unknownFileNames: string[];
}

const KNOWN_LOADERS = new Set(['forge', 'fabric', 'neoforge', 'quilt', 'vanilla']);

/**
 * Identifies an instance's mod jars against Modrinth by file hash and reports
 * which of them have a newer version for the instance's game version/loader.
 * Identification is exact (hash equality), never name-based guessing: a jar
 * that matches nothing is reported as unknown rather than mislabeled.
 */
export async function checkInstanceModUpdates(options: {
  provider: ContentProviderClient;
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  minecraftVersion: string;
  loader?: string;
  signal?: AbortSignal;
}): Promise<ModUpdateCheckResult> {
  const mods = await listInstanceMods({
    minecraftRoot: options.minecraftRoot,
    versionId: options.versionId,
    gameDirectory: options.gameDirectory
  });
  const hashes = new Map<string, string>();
  for (let index = 0; index < mods.length; index += 8) {
    await Promise.all(mods.slice(index, index + 8).map(async (mod) => {
      hashes.set(mod.fileName, await hashContentFile(mod.filePath, 'sha512'));
    }));
  }
  const byHash = await options.provider.versionsByHashes([...hashes.values()], options.signal);
  const projectIds = [...new Set([...byHash.values()].map(version => version.projectId))];
  const projects = projectIds.length ? await options.provider.projectsByIds(projectIds, options.signal).catch(() => new Map()) : new Map();

  const identified: IdentifiedMod[] = [];
  const unknownFileNames: string[] = [];
  const currentByFile = new Map<string, { mod: InstanceModInfo; versionId: string; projectId: string }>();
  for (const mod of mods) {
    const version = byHash.get((hashes.get(mod.fileName) ?? '').toLowerCase());
    if (!version) { unknownFileNames.push(mod.fileName); continue; }
    const title = projects.get(version.projectId)?.title ?? mod.metadata?.mods[0]?.displayName ?? mod.metadata?.mods[0]?.modId ?? mod.guessedName;
    identified.push({
      fileName: mod.fileName,
      enabled: mod.enabled,
      projectId: version.projectId,
      projectTitle: title,
      installedVersionId: version.id,
      installedVersion: version.version
    });
    currentByFile.set(mod.fileName, { mod, versionId: version.id, projectId: version.projectId });
  }

  const loader = options.loader && KNOWN_LOADERS.has(options.loader) ? options.loader as ContentVersionsRequest['loader'] : undefined;
  const updates: Array<ModUpdateFinding | undefined> = new Array(identified.length);
  await runWithConcurrency(identified, 4, async (entry, index) => {
    const current = currentByFile.get(entry.fileName);
    if (!current) return;
    const versions = await options.provider.versions({
      provider: 'modrinth',
      projectId: entry.projectId,
      minecraftVersion: options.minecraftVersion,
      loader
    }, options.signal).catch(() => []);
    const latest = pickLatestCompatibleVersion(versions);
    if (latest && latest.id !== entry.installedVersionId) {
      updates[index] = { ...entry, latestVersionId: latest.id, latestVersion: latest.version };
    }
  }, options.signal ? () => options.signal!.aborted : undefined);
  return { identified, updates: updates.filter((u): u is ModUpdateFinding => Boolean(u)), unknownFileNames };
}

function pickLatestCompatibleVersion(versions: ContentVersion[]): ContentVersion | undefined {
  if (!versions.length) return undefined;
  const releases = versions.filter((v) => !v.releaseChannel || v.releaseChannel === 'release');
  const pool = releases.length > 0 ? releases : versions;
  return [...pool].sort((a, b) => {
    const ta = Date.parse(a.published);
    const tb = Date.parse(b.published);
    if (Number.isFinite(tb) && Number.isFinite(ta) && tb !== ta) return tb - ta;
    return 0;
  })[0];
}
