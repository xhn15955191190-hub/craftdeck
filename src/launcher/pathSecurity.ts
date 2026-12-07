import fs from 'node:fs/promises';
import path from 'node:path';

export function sameFsPath(left: string, right: string): boolean {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

/**
 * Verifies that `lexicalPath` and its `fs.realpath()` result `canonicalPath`
 * represent the same non-symlink filesystem location.
 *
 * On Windows, ancestor directories may be addressed via 8.3 short names
 * (e.g. `C:\Users\RUNNER~1\...` -> `C:\Users\runneradmin\...`) even when no
 * symlink or directory junction exists. When `lexicalPath` and `canonicalPath`
 * differ on win32, we walk every segment from the drive root and require:
 *  - identical drive root & segment depth,
 *  - `lstat(prefix).isSymbolicLink() === false` for every segment (blocks symlinks & NTFS junctions),
 *  - every differing segment is an 8.3 short-name candidate containing `~`.
 */
export async function isNonSymlinkRealpathEquivalent(
  lexicalPath: string,
  canonicalPath: string
): Promise<boolean> {
  if (sameFsPath(lexicalPath, canonicalPath)) return true;
  if (process.platform !== 'win32') return false;

  const lexParsed = path.parse(lexicalPath);
  const canParsed = path.parse(canonicalPath);
  if (lexParsed.root.toLowerCase() !== canParsed.root.toLowerCase()) return false;

  const lexParts = lexicalPath.slice(lexParsed.root.length).split(/[\\/]+/).filter(Boolean);
  const canParts = canonicalPath.slice(canParsed.root.length).split(/[\\/]+/).filter(Boolean);
  if (lexParts.length !== canParts.length) return false;

  let cursor = lexParsed.root;
  for (let i = 0; i < lexParts.length; i += 1) {
    const lexSeg = lexParts[i]!;
    const canSeg = canParts[i]!;
    cursor = path.join(cursor, lexSeg);
    let stat: import('node:fs').Stats;
    try {
      stat = await fs.lstat(cursor);
    } catch {
      return false;
    }
    if (stat.isSymbolicLink()) return false;
    if (lexSeg.toLowerCase() !== canSeg.toLowerCase() && !lexSeg.includes('~')) {
      return false;
    }
  }
  return true;
}
