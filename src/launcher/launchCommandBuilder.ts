import fs from 'node:fs';
import path from 'node:path';
import type { LaunchCommand, LauncherSettings, ParsedMinecraftVersion } from './launcherSchemas.js';
import { validateJavaPath, validateMinecraftRoot } from './launcherSettings.js';
import { offlineLaunchIdentity, validateLaunchIdentity, type LaunchIdentity } from './launchIdentity.js';
import { resolveLaunchGameDirectory } from './gameDirectoryResolver.js';
import { getAppVersion } from '../desktop/dataVersion.js';
export { generateOfflineUuid } from './launchIdentity.js';

export type LaunchServerAddress = {
  host: string;
  port: number;
};

/**
 * Minecraft 1.20+ (and weekly snapshots from 23w14a onward) support
 * --quickPlayMultiplayer; older clients use --server/--port.
 */
export function supportsQuickPlayMultiplayer(minecraftVersion: string): boolean {
  const id = minecraftVersion.trim();
  const release = /^(\d+)\.(\d+)/.exec(id);
  if (release) {
    const major = Number(release[1]);
    const minor = Number(release[2]);
    return major > 1 || (major === 1 && minor >= 20);
  }
  // Weekly snapshots: YYwWWa (e.g. 24w14a). Quick Play landed in 23w14a.
  const weekly = /^(\d{2})w(\d{2})[a-z]?$/i.exec(id);
  if (weekly) {
    const year = Number(weekly[1]);
    const week = Number(weekly[2]);
    return year > 23 || (year === 23 && week >= 14);
  }
  return false;
}

/** True when host looks like an unbracketed IPv6 literal. */
export function isUnbracketedIpv6Host(host: string): boolean {
  return host.includes(':') && !host.startsWith('[');
}

/** Format host:port for --quickPlayMultiplayer (bracket IPv6 literals). */
export function formatQuickPlayMultiplayerAddress(address: LaunchServerAddress): string {
  const { host, port } = validateLaunchServerAddress(address);
  if (isUnbracketedIpv6Host(host)) {
    return `[${host}]:${port}`;
  }
  return `${host}:${port}`;
}

export function validateLaunchServerAddress(address: LaunchServerAddress): LaunchServerAddress {
  let host = address.host.trim();
  // Accept already-bracketed IPv6 and normalize to bare form for --server.
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  if (!host || host.length > 253 || /\s/.test(host) || /[\r\n\0]/.test(host)) {
    throw new Error('LAUNCH_SERVER_HOST_INVALID');
  }
  const port = address.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('LAUNCH_SERVER_PORT_INVALID');
  }
  return { host, port };
}

export function buildServerConnectArgs(
  minecraftVersion: string,
  address: LaunchServerAddress
): string[] {
  const validated = validateLaunchServerAddress(address);
  if (supportsQuickPlayMultiplayer(minecraftVersion)) {
    return ['--quickPlayMultiplayer', formatQuickPlayMultiplayerAddress(validated)];
  }
  return ['--server', validated.host, '--port', String(validated.port)];
}

export function validateLaunchWorldName(worldName: string): string {
  const clean = worldName.trim();
  if (!clean || clean.length > 200 || clean === '.' || clean === '..' || /[\\/\0\r\n]/.test(clean)) {
    throw new Error('LAUNCH_WORLD_NAME_INVALID');
  }
  return clean;
}

export function buildWorldConnectArgs(minecraftVersion: string, worldName: string): string[] {
  const validated = validateLaunchWorldName(worldName);
  if (!supportsQuickPlayMultiplayer(minecraftVersion)) {
    return [];
  }
  return ['--quickPlaySingleplayer', validated];
}

export function buildVersionClasspath(
  minecraftRoot: string,
  version: ParsedMinecraftVersion
): { entries: string[]; missing: string[] } {
  const root = validateMinecraftRoot(minecraftRoot);
  const entries: string[] = [];
  const missing: string[] = [];

  for (const library of version.libraries) {
    if (library.classpath === false) continue;
    const libraryPath = safeLaunchPath(path.join(root, 'libraries'), library.path);
    if (isRegularFile(libraryPath)) {
      entries.push(libraryPath);
    } else {
      missing.push(normalizeMissingPath(path.join('libraries', library.path)));
    }
  }

  const versionJar = version.clientJarPath ?? path.join(version.versionPath, `${version.folderName}.jar`);
  safeLaunchPath(root, path.relative(root, versionJar));
  if (isRegularFile(versionJar)) {
    entries.push(versionJar);
  } else {
    missing.push(normalizeMissingPath(path.relative(root, versionJar)));
  }

  for (const native of version.nativeArchives ?? []) {
    const nativePath = safeLaunchPath(path.join(root, 'libraries'), native.path);
    if (!isRegularFile(nativePath)) missing.push(normalizeMissingPath(path.join('libraries', native.path)));
  }
  return { entries: [...new Set(entries)], missing: [...new Set(missing)] };
}

export function buildLaunchCommand(options: {
  minecraftRoot: string;
  version: ParsedMinecraftVersion;
  settings: LauncherSettings;
  nativesDirectory: string;
  identity?: LaunchIdentity;
  gameDirectory?: string;
  serverAddress?: LaunchServerAddress;
  worldName?: string;
}): LaunchCommand {
  const minecraftRoot = validateMinecraftRoot(options.minecraftRoot);
  const javaPath = validateJavaPath(options.settings.javaPath);
  const classpath = buildVersionClasspath(minecraftRoot, options.version);
  if (!options.identity && options.settings.authMode !== 'offline') throw new Error('LAUNCH_IDENTITY_REQUIRED');
  const identity = validateLaunchIdentity(options.identity ?? offlineLaunchIdentity(options.settings.playerName || 'Player'));
  const gameDirectory = resolveLaunchGameDirectory(minecraftRoot, options.gameDirectory);
  const serverAddress = options.serverAddress
    ? validateLaunchServerAddress(options.serverAddress)
    : undefined;
  const worldName = !serverAddress && options.worldName?.trim()
    ? validateLaunchWorldName(options.worldName)
    : undefined;
  const variables = buildVariables({
    minecraftRoot,
    version: options.version,
    settings: options.settings,
    nativesDirectory: options.nativesDirectory,
    identity,
    gameDirectory,
    classpath: classpath.entries,
    quickPlayMultiplayer: serverAddress ? formatQuickPlayMultiplayerAddress(serverAddress) : '',
    quickPlaySingleplayer: worldName ?? ''
  });

  const jvmArgs = buildJvmArgs(options.version, options.settings, variables);
  const gameArgs = [
    ...normalizeNeoForgeFancyModLoaderArgs(buildGameArgs(options.version, variables), options.version.loaderType, options.version.minecraftVersion || options.version.id),
    ...(serverAddress ? buildServerConnectArgs(options.version.minecraftVersion || options.version.id, serverAddress) : []),
    ...(worldName ? buildWorldConnectArgs(options.version.minecraftVersion || options.version.id, worldName) : [])
  ];
  const missing = [...classpath.missing];
  if (options.version.assetIndexId && !fs.existsSync(path.join(minecraftRoot, 'assets', 'indexes', `${options.version.assetIndexId}.json`))) {
    missing.push(normalizeMissingPath(path.join('assets', 'indexes', `${options.version.assetIndexId}.json`)));
  }
  if (!options.version.mainClass) {
    missing.push('mainClass');
  }

  return {
    command: javaPath,
    args: [
      `-Xms${options.settings.minMemoryMb}M`,
      `-Xmx${options.settings.maxMemoryMb}M`,
      ...splitCommandLine(options.settings.extraJvmArgs),
      ...(identity.kind === 'authlib' ? [`-javaagent:${identity.authlibInjectorPath}=${identity.authServer}`] : []),
      ...jvmArgs,
      options.version.mainClass,
      ...gameArgs
    ],
    cwd: gameDirectory,
    classpath: classpath.entries,
    mainClass: options.version.mainClass,
    missing
  };
}

function buildVariables(options: {
  minecraftRoot: string;
  version: ParsedMinecraftVersion;
  settings: LauncherSettings;
  nativesDirectory: string;
  identity: LaunchIdentity;
  gameDirectory: string;
  classpath: string[];
  quickPlayMultiplayer?: string;
  quickPlaySingleplayer?: string;
}): Record<string, string> {
  const identity = options.identity;
  return {
    auth_player_name: identity.playerName,
    version_name: options.version.id,
    game_directory: options.gameDirectory,
    assets_root: path.join(options.minecraftRoot, 'assets'),
    assets_index_name: options.version.assetIndexId,
    auth_uuid: identity.uuid.replaceAll('-', ''),
    auth_access_token: identity.accessToken,
    auth_session: `token:${identity.accessToken}:${identity.uuid.replaceAll('-', '')}`,
    user_properties: '{}',
    user_type: identity.kind === 'microsoft' ? 'msa' : identity.kind === 'authlib' ? 'mojang' : 'legacy',
    version_type: options.version.type || 'release',
    natives_directory: options.nativesDirectory,
    launcher_name: 'Minecraft AI Companion',
    launcher_version: getAppVersion(),
    classpath: options.classpath.join(path.delimiter),
    classpath_separator: path.delimiter,
    library_directory: path.join(options.minecraftRoot, 'libraries'),
    resolution_width: String(options.settings.gameWindowWidth),
    resolution_height: String(options.settings.gameWindowHeight),
    clientid: identity.clientId ?? 'offline',
    auth_xuid: identity.xuid ?? '0',
    game_assets: path.join(options.minecraftRoot, 'assets', 'virtual', options.version.assetIndexId),
    quickPlayPath: '',
    quickPlaySingleplayer: options.quickPlaySingleplayer ?? '',
    quickPlayMultiplayer: options.quickPlayMultiplayer ?? '',
    quickPlayRealms: ''
  };
}

function buildJvmArgs(
  version: ParsedMinecraftVersion,
  settings: LauncherSettings,
  variables: Record<string, string>
): string[] {
  const resolvedVersionArgs = version.arguments.jvm.length
    ? replaceVariables(version.arguments.jvm, variables)
    : [
      '-Djava.library.path=${natives_directory}',
      '-cp',
      '${classpath}'
    ].map((arg) => replaceVariable(arg, variables));

  // Forge's bootstrap ignores the untransformed client JAR while loading its
  // transformed Minecraft module. Custom profile IDs can differ from the actual
  // inherited client JAR; retaining only ${version_name}.jar loads both modules.
  // NeoForge shares the same BootstrapLauncher and module layer, so it needs the
  // same exclusion — gating on loaderType 'forge' alone missed it and the
  // vanilla JAR collided with the transformed module (R7-NEOFORGE-LAUNCH-1).
  const clientJarName = path.basename(version.clientJarPath ?? path.join(version.versionPath, `${version.folderName}.jar`));
  const usesForgeBootstrap = version.mainClass === 'cpw.mods.bootstraplauncher.BootstrapLauncher'
    || version.mainClass === 'net.minecraftforge.bootstrap.ForgeBootstrap';
  const versionArgs = (version.loaderType === 'forge' || version.loaderType === 'neoforge') && usesForgeBootstrap
    ? resolvedVersionArgs.map(arg => {
      const prefix = '-DignoreList=';
      if (!arg.startsWith(prefix) || arg.slice(prefix.length).split(',').includes(clientJarName)) return arg;
      return `${arg}${arg.endsWith('=') || arg.endsWith(',') ? '' : ','}${clientJarName}`;
    })
    : resolvedVersionArgs;

  const hasClasspath = versionArgs.some(arg => ['-cp', '-classpath', '--class-path'].includes(arg) || arg.startsWith('--class-path='));
  const hasNatives = versionArgs.some((arg) => arg.startsWith('-Djava.library.path='));
  return [
    ...(hasNatives ? [] : [`-Djava.library.path=${variables.natives_directory}`]),
    ...versionArgs,
    ...(hasClasspath ? [] : ['-cp', variables.classpath])
  ];
}


/** NeoForge FancyModLoader expects --fml.neoForgeVersion / --fml.neoFormVersion.
 *  Some exported profiles still carry Forge-era flag names; rewrite them so launch
 *  does not hand FML an unrecognized option. */
/** NeoForge 1.20.1 still ships FancyModLoader that requires the Forge-era
 *  --fml.forgeVersion / --fml.mcpVersion option names. Newer NeoForge FML wants
 *  --fml.neoForgeVersion / --fml.neoFormVersion instead. */
export function isLegacyNeoForgeFancyModLoader(minecraftVersion: string | undefined): boolean {
  if (!minecraftVersion) return false;
  const id = minecraftVersion.trim();
  const release = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(id);
  if (!release) return false;
  const major = Number(release[1]);
  const minor = Number(release[2]);
  const patch = Number(release[3] ?? '0');
  return major === 1 && minor === 20 && patch <= 1;
}

export function normalizeNeoForgeFancyModLoaderArgs(
  args: string[],
  loaderType: ParsedMinecraftVersion["loaderType"],
  minecraftVersion?: string
): string[] {
  if (loaderType !== "neoforge") return args;
  if (isLegacyNeoForgeFancyModLoader(minecraftVersion)) return args;
  return args.map((arg) => {
    if (arg === "--fml.forgeVersion") return "--fml.neoForgeVersion";
    if (arg === "--fml.mcpVersion") return "--fml.neoFormVersion";
    return arg;
  });
}

function buildGameArgs(version: ParsedMinecraftVersion, variables: Record<string, string>): string[] {
  if (version.arguments.game.length) {
    return replaceVariables(version.arguments.game, variables);
  }
  const appendResolution = (args: string[]): string[] => {
    const hasWidth = args.includes('--width');
    const hasHeight = args.includes('--height');
    const extra: string[] = [];
    if (!hasWidth && variables.resolution_width) extra.push('--width', variables.resolution_width);
    if (!hasHeight && variables.resolution_height) extra.push('--height', variables.resolution_height);
    return extra.length ? [...args, ...extra] : args;
  };
  if (version.minecraftArguments) {
    return appendResolution(replaceVariables(splitCommandLine(version.minecraftArguments), variables));
  }
  return appendResolution([
    '--username', variables.auth_player_name,
    '--version', variables.version_name,
    '--gameDir', variables.game_directory,
    '--assetsDir', variables.assets_root,
    '--assetIndex', variables.assets_index_name,
    '--uuid', variables.auth_uuid,
    '--accessToken', variables.auth_access_token,
    '--userType', variables.user_type
  ]);
}

function replaceVariables(args: string[], variables: Record<string, string>): string[] {
  return args.map((arg) => replaceVariable(arg, variables));
}

function replaceVariable(value: string, variables: Record<string, string>): string {
  return value.replace(/\$\{([^}]+)\}/g, (_match, key: string) => {
    if (!(key in variables)) throw new Error('LAUNCH_ARGUMENT_VARIABLE_UNSUPPORTED');
    return variables[key];
  });
}

function splitCommandLine(value: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if ((char === '"' || char === "'") && !quote) {
      quote = char;
      continue;
    }
    if (quote === char) {
      quote = undefined;
      continue;
    }
    if (!quote && /\s/.test(char)) {
      if (current) {
        args.push(current);
        current = '';
      }
      continue;
    }
    current += char;
  }
  if (current) args.push(current);
  if (quote) throw new Error('LAUNCH_JVM_ARGUMENTS_QUOTE_INVALID');
  return args;
}

function safeLaunchPath(root: string, relative: string): string {
  const target = path.resolve(root, relative);
  const child = path.relative(root, target);
  if (!child || child === '..' || child.startsWith(`..${path.sep}`) || path.isAbsolute(child) || path.isAbsolute(relative)) throw new Error('LAUNCH_FILE_PATH_INVALID');
  return target;
}

function isRegularFile(file: string) {
  try {
    const stat = fs.lstatSync(file);
    const resolved = fs.realpathSync(file);
    const same = process.platform === 'win32' ? resolved.toLowerCase() === path.resolve(file).toLowerCase() : resolved === path.resolve(file);
    return stat.isFile() && !stat.isSymbolicLink() && same;
  } catch { return false; }
}

function normalizeMissingPath(value: string): string {
  return value.split(path.sep).join('/');
}
