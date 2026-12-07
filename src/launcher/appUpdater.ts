import fs from 'node:fs/promises';
import path from 'node:path';

export type LauncherUpdateCheckResult = {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseName?: string;
  releaseNotes?: string;
  downloadUrl?: string;
  publishedAt?: string;
  checkedAt: string;
  error?: string;
};

export type LauncherUpdateDownloadState = {
  status: 'idle' | 'downloading' | 'ready' | 'canceled' | 'error';
  version?: string;
  filePath?: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  error?: string;
};

export const DEFAULT_UPDATE_REPO = 'xhn15955191190-hub/craftdeck';
const MAX_INSTALLER_BYTES = 300 * 1024 * 1024; // 300 MiB safety cap

function parseSemverTuple(raw: string): [number, number, number] {
  const cleaned = raw.trim().replace(/^v/i, '').split('-')[0] ?? '0.0.0';
  const parts = cleaned.split('.').map((n) => Number.parseInt(n, 10));
  return [
    Number.isFinite(parts[0]) ? parts[0]! : 0,
    Number.isFinite(parts[1]) ? parts[1]! : 0,
    Number.isFinite(parts[2]) ? parts[2]! : 0
  ];
}

/** Returns >0 if `a > b`, <0 if `a < b`, 0 if equal. */
export function compareSemver(a: string, b: string): number {
  const ta = parseSemverTuple(a);
  const tb = parseSemverTuple(b);
  for (let i = 0; i < 3; i += 1) {
    if (ta[i]! !== tb[i]!) return ta[i]! - tb[i]!;
  }
  return 0;
}

export function isTrustedInstallerDownloadUrl(url: string, repoSlug = DEFAULT_UPDATE_REPO): boolean {
  const clean = url.trim();
  const prefix = `https://github.com/${repoSlug.toLowerCase()}/releases/download/`;
  if (!clean.toLowerCase().startsWith(prefix)) return false;
  try {
    const parsed = new URL(clean);
    return parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'github.com' && /\.exe$/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

export async function downloadLauncherUpdateInstaller(options: {
  downloadUrl: string;
  version: string;
  updatesDir: string;
  repoSlug?: string;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
  onProgress?: (progress: { downloadedBytes: number; totalBytes: number; percent: number }) => void;
}): Promise<{ filePath: string; sizeBytes: number }> {
  const repoSlug = (options.repoSlug || DEFAULT_UPDATE_REPO).trim();
  if (!isTrustedInstallerDownloadUrl(options.downloadUrl, repoSlug)) {
    throw new Error('更新安装包地址不在受信任的 GitHub Releases 范围内');
  }

  const safeVersion = options.version.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 32) || 'latest';
  await fs.mkdir(options.updatesDir, { recursive: true });
  const finalPath = path.join(options.updatesDir, `CraftDeck-Setup-${safeVersion}.exe`);
  const partPath = `${finalPath}.part`;

  const fetcher = options.fetcher ?? fetch;
  const res = await fetcher(options.downloadUrl, {
    headers: { 'User-Agent': 'CraftDeck-Updater' },
    redirect: 'follow',
    signal: options.signal
  });
  if (!res.ok) {
    throw new Error(`下载安装包失败（HTTP ${res.status}）`);
  }

  const headerTotal = Number(res.headers.get('content-length') ?? 0);
  const totalBytes = Number.isFinite(headerTotal) && headerTotal > 0 ? headerTotal : 0;
  if (totalBytes > MAX_INSTALLER_BYTES) {
    throw new Error('更新安装包超过 300 MB 安全上限');
  }

  const handle = await fs.open(partPath, 'w');
  let downloadedBytes = 0;
  let lastEmitAt = 0;
  let firstTwoBytes: Buffer | null = null;

  try {
    if (res.body) {
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        downloadedBytes += value.byteLength;
        if (downloadedBytes > MAX_INSTALLER_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new Error('更新安装包超过 300 MB 安全上限');
        }
        if (!firstTwoBytes && value.byteLength >= 2) {
          firstTwoBytes = Buffer.from(value.subarray(0, 2));
        }
        await handle.write(value, 0, value.byteLength);
        const now = Date.now();
        if (now - lastEmitAt >= 120 || (totalBytes > 0 && downloadedBytes >= totalBytes)) {
          lastEmitAt = now;
          const percent = totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
          options.onProgress?.({ downloadedBytes, totalBytes, percent });
        }
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_INSTALLER_BYTES) throw new Error('更新安装包超过 300 MB 安全上限');
      downloadedBytes = buf.length;
      if (buf.length >= 2) firstTwoBytes = buf.subarray(0, 2);
      await handle.write(buf, 0, buf.length);
      options.onProgress?.({ downloadedBytes, totalBytes: downloadedBytes, percent: 100 });
    }
  } catch (error) {
    await handle.close().catch(() => undefined);
    await fs.rm(partPath, { force: true }).catch(() => undefined);
    throw error;
  }

  await handle.close();

  if (downloadedBytes < 1024 || !firstTwoBytes || firstTwoBytes[0] !== 0x4d || firstTwoBytes[1] !== 0x5a) {
    await fs.rm(partPath, { force: true }).catch(() => undefined);
    throw new Error('下载的文件不是有效的 Windows 安装程序（MZ 头部校验失败）');
  }

  await fs.rename(partPath, finalPath);
  options.onProgress?.({ downloadedBytes, totalBytes: totalBytes || downloadedBytes, percent: 100 });
  return { filePath: finalPath, sizeBytes: downloadedBytes };
}

export async function verifyDownloadedUpdateInstaller(filePath: string, updatesDir: string): Promise<string> {
  const lstat = await fs.lstat(filePath);
  if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.size < 1024 || lstat.size > MAX_INSTALLER_BYTES) {
    throw new Error('安装程序文件无效或已损坏');
  }
  const realDir = await fs.realpath(updatesDir);
  const realFile = await fs.realpath(filePath);
  const normDir = process.platform === 'win32' ? realDir.toLowerCase() : realDir;
  const normFile = process.platform === 'win32' ? realFile.toLowerCase() : realFile;
  if (!normFile.startsWith(`${normDir}${path.sep}`) || !normFile.endsWith('.exe')) {
    throw new Error('安装程序路径不在受管更新目录中');
  }
  const fh = await fs.open(realFile, 'r');
  try {
    const magic = Buffer.alloc(2);
    const { bytesRead } = await fh.read(magic, 0, 2, 0);
    if (bytesRead < 2 || magic[0] !== 0x4d || magic[1] !== 0x5a) {
      throw new Error('安装程序校验失败（非有效 Windows 可执行文件）');
    }
  } finally {
    await fh.close();
  }
  return realFile;
}

export async function checkLauncherUpdate(options: {
  currentVersion: string;
  repoSlug?: string;
  fetcher?: typeof fetch;
}): Promise<LauncherUpdateCheckResult> {
  const checkedAt = new Date().toISOString();
  const repoSlug = (options.repoSlug || DEFAULT_UPDATE_REPO).trim();
  const fetcher = options.fetcher ?? fetch;
  const [owner, repo] = repoSlug.split('/');
  const validSlug =
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoSlug)
    && owner !== '.' && owner !== '..'
    && repo !== '.' && repo !== '..';
  if (!validSlug) {
    return {
      currentVersion: options.currentVersion,
      latestVersion: options.currentVersion,
      hasUpdate: false,
      checkedAt,
      error: '更新仓库格式无效'
    };
  }
  try {
    const res = await fetcher(`https://api.github.com/repos/${repoSlug}/releases/latest`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `CraftDeck/${options.currentVersion}`
      },
      signal: AbortSignal.timeout(6_000)
    });
    if (res.status === 404) {
      return {
        currentVersion: options.currentVersion,
        latestVersion: options.currentVersion,
        hasUpdate: false,
        checkedAt
      };
    }
    if (!res.ok) {
      return {
        currentVersion: options.currentVersion,
        latestVersion: options.currentVersion,
        hasUpdate: false,
        checkedAt,
        error: `暂时无法检查更新（HTTP ${res.status}）`
      };
    }
    const data = (await res.json()) as {
      tag_name?: string;
      name?: string;
      body?: string;
      html_url?: string;
      published_at?: string;
      assets?: Array<{ name?: string; browser_download_url?: string }>;
    };
    const latestTag = (data.tag_name || options.currentVersion).replace(/^v/i, '');
    const expectedRepoPrefix = `https://github.com/${repoSlug.toLowerCase()}/releases/`;
    const isTrustedReleaseUrl = (url?: string): boolean =>
      Boolean(url && url.toLowerCase().startsWith(expectedRepoPrefix));
    const exeAsset = data.assets?.find((a) => a.name && /\.exe$/i.test(a.name) && isTrustedReleaseUrl(a.browser_download_url));
    const downloadUrl = exeAsset?.browser_download_url
      ?? (isTrustedReleaseUrl(data.html_url) ? data.html_url : `https://github.com/${repoSlug}/releases`);
    return {
      currentVersion: options.currentVersion,
      latestVersion: latestTag,
      hasUpdate: compareSemver(latestTag, options.currentVersion) > 0,
      releaseName: data.name || `CraftDeck v${latestTag}`,
      releaseNotes: (data.body ?? '').slice(0, 1200),
      downloadUrl,
      publishedAt: data.published_at,
      checkedAt
    };
  } catch {
    return {
      currentVersion: options.currentVersion,
      latestVersion: options.currentVersion,
      hasUpdate: false,
      checkedAt,
      error: '检查更新超时或网络不可用'
    };
  }
}
