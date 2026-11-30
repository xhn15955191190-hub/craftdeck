import path from 'node:path';

export type InstanceGameDirectoryMode = 'isolated' | 'shared' | 'custom';

/** Same path comparison the launcher already uses for managed installation records. */
export function sameFilesystemPath(left: string, right: string): boolean {
  const fold = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  return fold(left) === fold(right);
}

export function isolatedInstanceGameDirectory(minecraftRoot: string, versionId: string): string {
  return path.join(path.resolve(minecraftRoot), 'versions', versionId);
}

/** Classify an absolute gameDir relative to one Minecraft root + version id. */
export function classifyInstanceGameDirectory(
  minecraftRoot: string,
  versionId: string,
  gameDir: string
): InstanceGameDirectoryMode {
  const resolvedRoot = path.resolve(minecraftRoot);
  if (sameFilesystemPath(gameDir, isolatedInstanceGameDirectory(resolvedRoot, versionId))) return 'isolated';
  if (sameFilesystemPath(gameDir, resolvedRoot)) return 'shared';
  return 'custom';
}
