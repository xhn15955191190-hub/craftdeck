import path from 'node:path';
import type {
  MinecraftLoaderType,
  ParsedMinecraftLibrary,
  ParsedMinecraftVersion
} from './launcherSchemas.js';
import {
  readTrustedMinecraftVersionJson,
  resolveCanonicalMinecraftVersion,
  isCanonicalMinecraftVersionId,
  CanonicalMinecraftVersionError
} from './canonicalMinecraftVersionResolver.js';
import { validateMinecraftRoot } from './launcherSettings.js';
import {
  minecraftArchAliases,
  minecraftOsName,
  minecraftNativeArch,
  resolveLauncherPlatformContext,
  type LauncherPlatformContext
} from './platform.js';

type RawVersionJson = {
  id?: string;
  type?: string;
  clientVersion?: string;
  inheritsFrom?: string;
  jar?: string;
  mainClass?: string;
  assets?: string;
  javaVersion?: {
    component?: string;
    majorVersion?: number;
  };
  downloads?: {
    client?: RawDownloadDescriptor;
  };
  assetIndex?: RawDownloadDescriptor & { id?: string };
  libraries?: RawLibrary[];
  minecraftArguments?: string;
  arguments?: {
    game?: RawArgument[];
    jvm?: RawArgument[];
  };
};

type RawLibrary = {
  name?: string;
  downloads?: {
    artifact?: {
      path?: string;
      url?: string;
      sha1?: string;
      size?: number;
    };
    classifiers?: Record<string, RawDownloadDescriptor>;
  };
  natives?: Record<string, string>;
  extract?: { exclude?: string[] };
  rules?: RawRule[];
};

type RawDownloadDescriptor = {
  path?: string;
  url?: string;
  sha1?: string;
  size?: number;
};

type RawArgument = string | {
  rules?: RawRule[];
  value?: string | string[];
};

type RawRule = {
  action?: 'allow' | 'disallow' | string;
  os?: {
    name?: string;
    arch?: string;
    version?: string;
  };
  features?: Record<string, boolean>;
};

export async function parseInstalledVersion(
  minecraftRoot: string,
  versionId: string,
  environment: Partial<LauncherPlatformContext> = {}
): Promise<ParsedMinecraftVersion> {
  const root = validateMinecraftRoot(minecraftRoot);
  const platformContext = resolveLauncherPlatformContext(environment);
  const tree = await loadVersionTree(root, versionId, new Set<string>(), platformContext);
  const raw = tree.raw;
  const libraries = normalizeLibraries(raw.libraries ?? [], platformContext);
  const folderName = versionId;
  const versionPath = path.join(root, 'versions', folderName);
  const jsonPath = path.join(versionPath, `${folderName}.json`);

  return {
    id: raw.id || versionId,
    folderName,
    versionPath,
    jsonPath,
    mainClass: raw.mainClass || '',
    minecraftVersion: tree.minecraftVersion,
    type: raw.type || 'release',
    inheritsFrom: raw.inheritsFrom,
    ...(typeof raw.javaVersion?.majorVersion === 'number' && Number.isInteger(raw.javaVersion.majorVersion) && raw.javaVersion.majorVersion > 0
      ? { requiredJavaMajor: raw.javaVersion.majorVersion }
      : {}),
    assetIndexId: raw.assetIndex?.id || raw.assets || '',
    clientDownload: normalizeDownloadDescriptor(raw.downloads?.client),
    clientJarPath: path.join(root, 'versions', tree.clientJarId, `${tree.clientJarId}.jar`),
    nativeArchives: selectNativeArchives(libraries, platformContext),
    assetIndex: raw.assetIndex
      ? { id: raw.assetIndex.id, ...normalizeDownloadDescriptor(raw.assetIndex) }
      : undefined,
    libraries,
    minecraftArguments: raw.minecraftArguments,
    arguments: {
      game: normalizeArguments(raw.arguments?.game ?? [], platformContext),
      jvm: normalizeArguments(raw.arguments?.jvm ?? [], platformContext)
    },
    loaderType: detectLoaderType(raw)
  };
}

export function libraryNameToRelativePath(name: string): string {
  const [coordinate, extension = 'jar'] = name.split('@');
  const parts = coordinate.split(':');
  if (parts.length < 3 || parts.length > 4 || !parts.every(part => /^[\w.+-]+$/.test(part)) || !/^\w+$/.test(extension)) throw new Error('LIBRARY_COORDINATE_INVALID');
  const [group, artifact, version, classifier] = parts;
  const fileName = classifier
    ? `${artifact}-${version}-${classifier}.${extension}`
    : `${artifact}-${version}.${extension}`;
  return path.join(...group.split('.'), artifact, version, fileName);
}

async function loadVersionTree(
  root: string,
  versionId: string,
  seen: Set<string>,
  environment: LauncherPlatformContext
): Promise<{ raw: RawVersionJson; clientJarId: string; minecraftVersion: string }> {
  if (seen.has(versionId)) {
    throw new Error(`Circular Minecraft version inheritance: ${versionId}`);
  }
  if (seen.size >= 16) throw new Error('VERSION_INHERITANCE_TOO_DEEP');
  seen.add(versionId);

  const current = await readVersionJson(root, versionId);
  const claims = { ...current };
  if (typeof claims.inheritsFrom === 'string' && claims.inheritsFrom && !isCanonicalMinecraftVersionId(claims.inheritsFrom)) delete claims.inheritsFrom;
  let minecraftVersion: string | undefined;
  try { minecraftVersion = resolveCanonicalMinecraftVersion(claims, versionId).minecraftVersion; }
  catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'launcher_minecraft_version_unresolved')) throw error;
  }
  if (current.jar && (path.basename(current.jar) !== current.jar || /[\\/:]/.test(current.jar) || current.jar === '..')) throw new Error('CLIENT_JAR_ID_INVALID');
  if (!current.inheritsFrom) {
    if (!minecraftVersion) throw new CanonicalMinecraftVersionError('launcher_minecraft_version_unresolved');
    return { raw: current, clientJarId: current.jar || versionId, minecraftVersion };
  }

  const parent = await loadVersionTree(root, current.inheritsFrom, seen, environment);
  if (minecraftVersion && minecraftVersion !== parent.minecraftVersion) throw new Error('MINECRAFT_VERSION_CONFLICT');
  return { raw: mergeVersionJson(parent.raw, current, environment),
    clientJarId: current.jar || (current.downloads?.client ? versionId : parent.clientJarId),
    minecraftVersion: parent.minecraftVersion };
}

async function readVersionJson(root: string, versionId: string): Promise<RawVersionJson> {
  return await readTrustedMinecraftVersionJson(root, versionId) as RawVersionJson;
}

function mergeVersionJson(parent: RawVersionJson, child: RawVersionJson, environment: LauncherPlatformContext): RawVersionJson {
  return {
    ...parent,
    ...child,
    libraries: deduplicateInheritedLibraries(parent.libraries ?? [], child.libraries ?? [], environment),
    arguments: {
      game: [
        ...(parent.arguments?.game ?? []),
        ...(child.arguments?.game ?? [])
      ],
      jvm: [
        ...(parent.arguments?.jvm ?? []),
        ...(child.arguments?.jvm ?? [])
      ]
    },
    minecraftArguments: child.minecraftArguments ?? parent.minecraftArguments,
    downloads: {
      ...(parent.downloads ?? {}),
      ...(child.downloads ?? {})
    },
    assetIndex: child.assetIndex ?? parent.assetIndex,
    assets: child.assets ?? parent.assets,
    javaVersion: child.javaVersion ?? parent.javaVersion
  };
}

function normalizeLibraries(
  libraries: RawLibrary[],
  environment: LauncherPlatformContext
): ParsedMinecraftLibrary[] {
  return libraries
    .filter((library): library is RawLibrary & { name: string } => Boolean(library.name))
    .filter((library) => rulesAllowPlatform(library.rules, environment))
    .filter(library => nativeArtifactMatchesArch(library.name, environment.arch))
    .map((library) => ({
      name: library.name,
      path: library.downloads?.artifact?.path || libraryNameToRelativePath(library.name),
      download: normalizeDownloadDescriptor(library.downloads?.artifact),
      classifiers: normalizeClassifierDownloads(library.downloads?.classifiers),
      natives: library.natives,
      classpath: !(library.natives && !library.downloads?.artifact),
      extract: library.extract
    }));
}

function libraryDedupKey(library: RawLibrary): string {
  const parts = (library.name ?? '').split(':');
  const classifier = parts.slice(3).join(':');
  const nativeOnlyTag = !classifier && library.natives && !library.downloads?.artifact ? ':__natives' : '';
  return `${parts[0]}:${parts[1]}:${classifier}${nativeOnlyTag}`;
}

// Child group:artifact:classifier wins for the active OS/arch. Filter child
// entries by platform rules before computing eviction keys so a non-Windows
// child override never drops a matching parent library (LWJGL 2.9.4 on 1.12.2).
function deduplicateInheritedLibraries(
  parent: RawLibrary[],
  child: RawLibrary[],
  environment: LauncherPlatformContext
): RawLibrary[] {
  const activeChildKeys = new Set(
    child
      .filter((library) =>
        Boolean(library.name)
        && rulesAllowPlatform(library.rules, environment)
        && nativeArtifactMatchesArch(library.name!, environment.arch)
      )
      .map(libraryDedupKey)
  );
  return [
    ...parent.filter((library) => !library.name || !activeChildKeys.has(libraryDedupKey(library))),
    ...child
  ];
}

function selectNativeArchives(libraries: ParsedMinecraftLibrary[], environment: LauncherPlatformContext) {
  const archives: Array<{ path: string; exclude: string[] }> = [];
  for (const library of libraries) {
    const template = library.natives?.[minecraftOsName(environment.platform)];
    const classifier = template?.replaceAll('${arch}', minecraftNativeArch(environment.arch));
    const descriptor = classifier ? library.classifiers?.[classifier] : undefined;
    // Preserve incomplete metadata for repair diagnostics; launch will report a missing native.
    if (classifier && !descriptor?.path) {
      archives.push({ path: libraryNameToRelativePath(`${library.name.split(':').slice(0, 3).join(':')}:${classifier}`), exclude: library.extract?.exclude ?? ['META-INF/'] });
      continue;
    }
    if (descriptor?.path) archives.push({ path: descriptor.path, exclude: library.extract?.exclude ?? ['META-INF/'] });
    else if (/:natives-/.test(library.name)) archives.push({ path: library.path, exclude: library.extract?.exclude ?? ['META-INF/'] });
  }
  return archives;
}

function nativeArtifactMatchesArch(name: string, arch: NodeJS.Architecture): boolean {
  const classifier = name.split(':')[3];
  if (!classifier?.startsWith('natives-')) return true;
  if (/(?:arm64|aarch64)$/.test(classifier)) return arch === 'arm64';
  if (/(?:x86|32)$/.test(classifier)) return arch === 'ia32';
  return arch === 'x64';
}

function normalizeDownloadDescriptor(value: RawDownloadDescriptor | undefined) {
  if (!value) return undefined;
  return {
    path: typeof value.path === 'string' ? value.path : undefined,
    url: typeof value.url === 'string' ? value.url : undefined,
    sha1: typeof value.sha1 === 'string' ? value.sha1.toLowerCase() : undefined,
    size: typeof value.size === 'number' && Number.isFinite(value.size) ? value.size : undefined
  };
}

function normalizeClassifierDownloads(value: Record<string, RawDownloadDescriptor> | undefined) {
  if (!value) return undefined;
  return Object.fromEntries(
    Object.entries(value).map(([key, descriptor]) => [key, normalizeDownloadDescriptor(descriptor)!])
  );
}

function normalizeArguments(args: RawArgument[], environment: LauncherPlatformContext): string[] {
  const result: string[] = [];
  for (const arg of args) {
    if (typeof arg === 'string') {
      result.push(arg);
      continue;
    }
    if (!arg || typeof arg !== 'object') continue;
    if (!rulesAllowPlatform(arg.rules, environment)) continue;
    if (typeof arg.value === 'string') {
      result.push(arg.value);
    } else if (Array.isArray(arg.value)) {
      result.push(...arg.value.filter((value): value is string => typeof value === 'string'));
    }
  }
  return result;
}

function rulesAllowPlatform(
  rules: RawRule[] | undefined,
  environment: LauncherPlatformContext
): boolean {
  if (!rules?.length) return true;
  let allowed = false;
  for (const rule of rules) {
    if (!rule || typeof rule !== 'object') continue;
    if (!ruleMatchesEnvironment(rule, environment)) continue;
    allowed = rule.action === 'allow';
  }
  return allowed;
}

function ruleMatchesEnvironment(rule: RawRule, environment: LauncherPlatformContext): boolean {
  return osRuleMatches(rule.os, environment) && featureRuleMatches(rule.features);
}

function osRuleMatches(ruleOs: RawRule['os'], environment: LauncherPlatformContext): boolean {
  if (!ruleOs) return true;
  if (ruleOs.name && ruleOs.name !== minecraftOsName(environment.platform)) return false;
  if (ruleOs.arch) {
    try { if (!minecraftArchAliases(environment.arch).some(alias => new RegExp(`^(?:${ruleOs.arch})$`).test(alias))) return false; }
    catch { return false; }
  }
  if (ruleOs.version) {
    try {
      if (!new RegExp(ruleOs.version).test(environment.osRelease)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function featureRuleMatches(features: RawRule['features']): boolean {
  if (!features) return true;
  const supportedFeatures: Record<string, boolean> = {
    has_custom_resolution: true,
    is_demo_user: false,
    has_quick_plays_support: false,
    is_quick_play_singleplayer: false,
    is_quick_play_multiplayer: false,
    is_quick_play_realms: false
  };
  return Object.entries(features).every(([key, expected]) => (supportedFeatures[key] ?? false) === expected);
}

function detectLoaderType(raw: RawVersionJson): MinecraftLoaderType {
  // Names are user-editable; only implementation classes and Maven groups establish a loader.
  const names = (raw.libraries ?? []).map(library => library.name ?? '').join(' ');
  if (/net\.neoforged:/.test(names)) return 'neoforge';
  if (/net\.minecraftforge:/.test(names) || raw.mainClass?.startsWith('net.minecraftforge.')) return 'forge';
  if (/net\.fabricmc:fabric-loader:/.test(names) || raw.mainClass?.startsWith('net.fabricmc.')) return 'fabric';
  if (/org\.quiltmc:quilt-loader:/.test(names) || raw.mainClass?.startsWith('org.quiltmc.')) return 'quilt';
  if (raw.mainClass === 'net.minecraft.client.main.Main') return 'vanilla';
  return 'unknown';
}
