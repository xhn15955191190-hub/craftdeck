import path from 'node:path';

export const STABLE_LAUNCHER_NAME = 'CraftDeck.exe';

export function resolveStableLauncherPath(input: {
  execPath: string;
  exists: (candidate: string) => boolean;
}): string | undefined {
  if (!path.win32.isAbsolute(input.execPath)) return undefined;
  const versionDir = path.win32.dirname(input.execPath);
  if (path.win32.basename(versionDir).toLowerCase() !== 'current') return undefined;
  const launcher = path.win32.join(path.win32.dirname(versionDir), STABLE_LAUNCHER_NAME);
  return input.exists(launcher) ? launcher : undefined;
}
