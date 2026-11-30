import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { LauncherVersionInfo, ParsedMinecraftVersion } from './launcherSchemas.js';
import { validateMinecraftRoot } from './launcherSettings.js';
import { buildVersionClasspath } from './launchCommandBuilder.js';
import { parseInstalledVersion } from './versionParser.js';

const INSTALLATION_RECORD_NAME = '.companion-installation.json';

export async function scanInstalledMinecraftVersions(options: { minecraftRoot: string; gameDirectories?: Readonly<Record<string, string>> }): Promise<LauncherVersionInfo[]> {
  const minecraftRoot = validateMinecraftRoot(options.minecraftRoot);
  const versionsDir = path.join(minecraftRoot, 'versions');
  const entries = await fsp.readdir(versionsDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });

  const inspected: Array<{ info: LauncherVersionInfo; managed: boolean; inheritsFrom?: string }> = [];
  const managedParents = new Set<string>();

  for (const entry of entries) {
    // Ignore hidden/internal directories such as `.install`, `.trash`, `.tmp`
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const info = await inspectVersionDirectory(minecraftRoot, entry.name, options.gameDirectories?.[entry.name]);
    const managed = isFile(path.join(info.versionPath, INSTALLATION_RECORD_NAME));
    const inheritsFrom = readInheritsFrom(info.jsonPath);
    if (managed && inheritsFrom && inheritsFrom !== entry.name) {
      managedParents.add(inheritsFrom);
    }
    inspected.push({ info, managed, inheritsFrom });
  }

  // Hide internal vanilla base versions that only exist as `inheritsFrom` parents
  // for CraftDeck-installed modded instances (e.g. `26.3` behind `26.3-fabric`).
  const versions = inspected
    .filter(({ info, managed }) => {
      if (!managedParents.has(info.versionId)) return true;
      if (managed) return true;
      if (options.gameDirectories?.[info.versionId]) return true;
      if (info.hasSaves || info.hasMods) return true;
      return false;
    })
    .map(({ info }) => info);

  return versions.sort((a, b) => a.versionId.localeCompare(b.versionId));
}

function readInheritsFrom(jsonPath: string): string | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as { inheritsFrom?: unknown };
    return typeof raw.inheritsFrom === 'string' && raw.inheritsFrom.trim() ? raw.inheritsFrom.trim() : undefined;
  } catch {
    return undefined;
  }
}

export async function inspectVersionDirectory(minecraftRoot: string, versionId: string, gameDirectory?: string): Promise<LauncherVersionInfo> {
  const root = validateMinecraftRoot(minecraftRoot);
  const versionPath = path.join(root, 'versions', versionId);
  const jsonPath = path.join(versionPath, `${versionId}.json`);
  const paths = buildVersionPaths(versionPath);

  let parsed: ParsedMinecraftVersion | undefined;
  const missing: string[] = [];
  try {
    parsed = await parseInstalledVersion(root, versionId);
  } catch (error) {
    missing.push(`version json: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (parsed && !parsed.mainClass) missing.push('mainClass');
  const clientJar = parsed?.clientJarPath ?? path.join(versionPath, `${versionId}.jar`);
  if (!isFile(clientJar)) missing.push(normalizeMissingPath(path.relative(root, clientJar)));
  if (parsed?.assetIndexId && !isFile(path.join(root, 'assets', 'indexes', `${parsed.assetIndexId}.json`))) {
    missing.push(normalizeMissingPath(path.join('assets', 'indexes', `${parsed.assetIndexId}.json`)));
  }
  if (parsed) {
    missing.push(...buildVersionClasspath(root, parsed).missing);
  }
  const uniqueMissing = [...new Set(missing)];

  // Content presence describes where the game actually runs from. An
  // instance bound to a separate game directory keeps its mods, config
  // and saves there, not under versions/<id>; reporting the version
  // directory instead disabled the mod list for exactly those instances
  // (round 3 acceptance R3-GUI-1). `paths` stays version-based: other
  // consumers rely on it living inside the Minecraft root.
  const contentPaths = gameDirectory ? buildVersionPaths(gameDirectory) : paths;
  const hasMods = isDirectory(contentPaths.mods);
  const hasKubejs = isDirectory(contentPaths.kubejs);

  return {
    versionId,
    versionName: versionId,
    versionPath,
    jsonPath,
    minecraftVersion: parsed?.minecraftVersion ?? '',
    loaderType: parsed?.loaderType ?? 'unknown',
    ...(parsed?.requiredJavaMajor ? { requiredJavaMajor: parsed.requiredJavaMajor } : {}),
    mainClass: parsed?.mainClass ?? '',
    isModpack: hasMods || hasKubejs || isDirectory(contentPaths.config),
    isLaunchable: uniqueMissing.length === 0,
    missing: uniqueMissing,
    hasMods,
    hasConfig: isDirectory(contentPaths.config),
    hasKubejs,
    hasResourcepacks: isDirectory(contentPaths.resourcepacks),
    hasSaves: isDirectory(contentPaths.saves),
    hasLogs: isDirectory(contentPaths.logs) || isFile(contentPaths.latestLog),
    paths
  };
}

export function buildVersionPaths(versionPath: string): LauncherVersionInfo['paths'] {
  return {
    mods: path.join(versionPath, 'mods'),
    config: path.join(versionPath, 'config'),
    kubejs: path.join(versionPath, 'kubejs'),
    resourcepacks: path.join(versionPath, 'resourcepacks'),
    saves: path.join(versionPath, 'saves'),
    logs: path.join(versionPath, 'logs'),
    latestLog: path.join(versionPath, 'logs', 'latest.log'),
    crashReports: path.join(versionPath, 'crash-reports')
  };
}

function normalizeMissingPath(value: string): string {
  return value.replace(/\\/g, '/');
}

function isDirectory(value: string): boolean {
  try {
    return fs.statSync(value).isDirectory();
  } catch {
    return false;
  }
}

function isFile(value: string): boolean {
  try {
    return fs.statSync(value).isFile();
  } catch {
    return false;
  }
}
