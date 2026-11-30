import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export type MinecraftVersionInfo = {
  versionName: string;
  versionPath: string;
  hasMods: boolean;
  hasConfig: boolean;
  hasKubejs: boolean;
  hasResourcepacks: boolean;
  hasSaves: boolean;
  hasLogs: boolean;
  paths: {
    mods: string;
    config: string;
    kubejs: string;
    resourcepacks: string;
    saves: string;
    logs: string;
    latestLog: string;
  };
};

export async function scanMinecraftVersions(minecraftDir: string): Promise<MinecraftVersionInfo[]> {
  const root = validateMinecraftDirectory(minecraftDir);
  const versionsDir = path.join(root, 'versions');
  const entries = await fsp.readdir(versionsDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });

  const versions: MinecraftVersionInfo[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const versionPath = path.join(versionsDir, entry.name);
    const paths = {
      mods: path.join(versionPath, 'mods'),
      config: path.join(versionPath, 'config'),
      kubejs: path.join(versionPath, 'kubejs'),
      resourcepacks: path.join(versionPath, 'resourcepacks'),
      saves: path.join(versionPath, 'saves'),
      logs: path.join(versionPath, 'logs'),
      latestLog: path.join(versionPath, 'logs', 'latest.log')
    };
    versions.push({
      versionName: entry.name,
      versionPath,
      hasMods: isDirectory(paths.mods),
      hasConfig: isDirectory(paths.config),
      hasKubejs: isDirectory(paths.kubejs),
      hasResourcepacks: isDirectory(paths.resourcepacks),
      hasSaves: isDirectory(paths.saves),
      hasLogs: isDirectory(paths.logs) || isFile(paths.latestLog),
      paths
    });
  }

  return versions.sort((a, b) => a.versionName.localeCompare(b.versionName));
}

export function validateMinecraftDirectory(value: string): string {
  const absolutePath = path.resolve(value);
  const stat = fs.statSync(absolutePath);
  if (!stat.isDirectory()) {
    throw new Error('.minecraft path must be a directory');
  }
  return absolutePath;
}

export function validateManagedMinecraftPath(targetPath: string, minecraftDir: string): string {
  const root = validateMinecraftDirectory(minecraftDir);
  const absoluteTarget = path.resolve(targetPath);
  const normalizedRoot = path.resolve(root);
  if (absoluteTarget !== normalizedRoot && !absoluteTarget.startsWith(`${normalizedRoot}${path.sep}`)) {
    throw new Error('targetPath must be inside managed .minecraft directory');
  }
  fs.statSync(absoluteTarget);
  return absoluteTarget;
}

export async function getLatestMinecraftLogPath(options: {
  minecraftDir: string;
  versionPath?: string;
  gameDirectory?: string;
}): Promise<string> {
  const minecraftDir = validateMinecraftDirectory(options.minecraftDir);
  const candidates = [
    // The bound game directory is resolved by the main process from its
    // own persisted locations, never from renderer input (R9-3).
    ...(options.gameDirectory ? [path.join(options.gameDirectory, 'logs', 'latest.log')] : []),
    ...(options.versionPath ? [path.join(validateManagedMinecraftPath(options.versionPath, minecraftDir), 'logs', 'latest.log')] : []),
    path.join(minecraftDir, 'logs', 'latest.log')
  ];

  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate;
  }
  throw new Error('latest.log not found');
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
