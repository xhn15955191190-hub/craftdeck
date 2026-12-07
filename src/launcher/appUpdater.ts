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

export const DEFAULT_UPDATE_REPO = 'xhn15955191190-hub/craftdeck';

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
