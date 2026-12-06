import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export type DiscoveredMinecraftRoot = {
  path: string;
  sourceLabel: string;
  versionCount: number;
  saveCount: number;
  isCurrent: boolean;
};

type CandidateSpec = {
  path: string;
  sourceLabel: string;
};

async function countVersionFolders(rootPath: string): Promise<number> {
  const versionsDir = path.join(rootPath, 'versions');
  let entries: Array<import('node:fs').Dirent>;
  try {
    entries = await fs.readdir(versionsDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let count = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const jsonPath = path.join(versionsDir, entry.name, `${entry.name}.json`);
    const exists = await fs.access(jsonPath).then(() => true, () => false);
    if (exists) count += 1;
  }
  return count;
}

async function countSaveFolders(rootPath: string): Promise<number> {
  const savesDir = path.join(rootPath, 'saves');
  try {
    const entries = await fs.readdir(savesDir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).length;
  } catch {
    return 0;
  }
}

export async function discoverMinecraftRoots(options?: {
  currentRoot?: string;
  extraCandidates?: CandidateSpec[];
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
}): Promise<DiscoveredMinecraftRoot[]> {
  const env = options?.env ?? process.env;
  const home = options?.homeDir ?? os.homedir();
  const platform = options?.platform ?? process.platform;
  const appData = env.APPDATA || (platform === 'win32' ? path.join(home, 'AppData', 'Roaming') : path.join(home, '.local', 'share'));

  const candidates: CandidateSpec[] = [...(options?.extraCandidates ?? [])];

  if (platform === 'win32') {
    candidates.push(
      { path: path.join(appData, '.minecraft'), sourceLabel: '官方启动器 / 通用目录' },
      { path: path.join(home, '.minecraft'), sourceLabel: '用户主目录' },
      { path: path.join(home, 'Documents', '.minecraft'), sourceLabel: '文档目录' },
      { path: path.join(home, 'Desktop', '.minecraft'), sourceLabel: '桌面 .minecraft' },
      { path: 'C:\\Games\\.minecraft', sourceLabel: 'C:\\Games 游戏目录' },
      { path: 'D:\\Games\\.minecraft', sourceLabel: 'D:\\Games 游戏目录' },
      { path: 'D:\\.minecraft', sourceLabel: 'D 盘根目录' },
      { path: 'E:\\Games\\.minecraft', sourceLabel: 'E:\\Games 游戏目录' },
      { path: 'E:\\.minecraft', sourceLabel: 'E 盘根目录' },
      { path: path.join(appData, '.hmcl', '.minecraft'), sourceLabel: 'HMCL 目录' },
      { path: path.join(home, 'AppData', 'Local', '.minecraft'), sourceLabel: 'Local AppData' }
    );
  } else if (platform === 'darwin') {
    candidates.push(
      { path: path.join(home, 'Library', 'Application Support', 'minecraft'), sourceLabel: '官方启动器目录' },
      { path: path.join(home, '.minecraft'), sourceLabel: '用户主目录' }
    );
  } else {
    candidates.push(
      { path: path.join(home, '.minecraft'), sourceLabel: '官方启动器 / 通用目录' },
      { path: path.join(appData, 'minecraft'), sourceLabel: 'XDG 数据目录' }
    );
  }

  const currentResolved = options?.currentRoot?.trim() ? path.resolve(options.currentRoot).toLowerCase() : '';
  const seen = new Set<string>();
  const discovered: DiscoveredMinecraftRoot[] = [];

  for (const candidate of candidates) {
    if (!candidate.path.trim()) continue;
    const resolved = path.resolve(candidate.path);
    const key = resolved.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const stat = await fs.stat(resolved).catch(() => undefined);
    if (!stat?.isDirectory()) continue;

    const versionsExists = await fs.stat(path.join(resolved, 'versions')).then((s) => s.isDirectory(), () => false);
    if (!versionsExists) continue;

    const [versionCount, saveCount] = await Promise.all([
      countVersionFolders(resolved),
      countSaveFolders(resolved)
    ]);

    discovered.push({
      path: resolved,
      sourceLabel: candidate.sourceLabel,
      versionCount,
      saveCount,
      isCurrent: currentResolved === key
    });
  }

  discovered.sort((a, b) => b.versionCount - a.versionCount || b.saveCount - a.saveCount);
  return discovered;
}
