import fs from 'node:fs';
import path from 'node:path';

/** Explicit installed-instance / PCL resolution wins. Legacy callers retain the root directory. */
export function resolveLaunchGameDirectory(minecraftRoot: string, explicit?: string): string {
  const requested = explicit ?? minecraftRoot;
  if (!path.isAbsolute(requested) || /^[\\/]{2}/.test(requested) || /[\u0000-\u001f]/.test(requested)) throw new Error('GAME_DIRECTORY_INVALID');
  const directory = path.resolve(requested);
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('GAME_DIRECTORY_INVALID');
  return directory;
}
