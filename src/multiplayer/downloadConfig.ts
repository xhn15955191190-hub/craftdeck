/**
 * On-demand Terracotta download configuration.
 * Download order (see downloadSources.ts): cnb.cool → gitee → gh-proxy.com → GitHub.
 * Binary is never bundled into the installer; hash-verified on download.
 * Pinned to Terracotta v0.4.2 (same as HMCL-dev/HMCL main). Default IPC kernel remains Mock
 * until WinTun / live-kernel acceptance is approved.
 */

export type KernelDownloadMirror = {
  id: string;
  label: string;
  kind: 'github_release' | 'gitee_release' | 'custom';
  notes: string;
};

export const TERRACOTTA_GITHUB_REPO = 'burningtnt/Terracotta';
export const TERRACOTTA_VERSION = '0.4.2';

/** Default upstream (selected for download URL construction). */
export const TERRACOTTA_DEFAULT_DOWNLOAD: KernelDownloadMirror = {
  id: 'github',
  label: 'GitHub Releases',
  kind: 'github_release',
  notes: '官方默认源；国内可能较慢。'
};

/**
 * Mirror candidates — probed 2026-10-31; NOT product-selected.
 * gitee / cnb.cool / gh-proxy.com returned identical SHA-256 for windows pkg;
 * ghproxy.com returned HTML; mirror.ghproxy.com SSL failed.
 */
export const TERRACOTTA_MIRROR_CANDIDATES: KernelDownloadMirror[] = [
  {
    id: 'gitee',
    label: 'Gitee Releases（上游维护镜像）',
    kind: 'gitee_release',
    notes: 'https://gitee.com/burningtnt/Terracotta/releases — 探针哈希一致，未默认启用。'
  },
  {
    id: 'cnb_cool',
    label: 'cnb.cool（HMCL downloads_CN）',
    kind: 'custom',
    notes: 'HMCL terracotta.json downloads_CN 条目；探针哈希一致，未选用。'
  },
  {
    id: 'ghproxy',
    label: 'GitHub 代理（社区）',
    kind: 'custom',
    notes: 'gh-proxy.com 探针哈希一致；ghproxy.com 返回 HTML；mirror.ghproxy.com SSL 失败。未选用。'
  },
  {
    id: 'owned_cdn',
    label: '自有域名/对象存储镜像',
    kind: 'custom',
    notes: '与 updater 同源策略一致时可锁 hash 分发；需运维带宽，未选用。'
  }
];

/** One platform package (+ optional inner executable identity after extract). */
export type TerracottaPlatformPin = {
  classifier: string;
  assetName: string;
  downloadUrl: string;
  /** SHA-256 of the -pkg.tar.gz (matches GitHub release digest). */
  sha256: string;
  bytes: number;
  executableName: string;
  /** SHA-256 of the executable inside the pkg (computed on box; not executed). */
  executableSha256: string;
};

export type TerracottaAssetIdentity = {
  version: string;
  /** Primary platform package file name (Windows x64 for desktop default). */
  assetName: string;
  sha256: string;
  downloadUrl: string;
  sourcePage: string;
  executableName: string;
  executableSha256: string;
};

export type TerracottaPinSet = {
  version: string;
  tag: string;
  sourcePage: string;
  auditedAt: string;
  reason: string;
  primary: TerracottaAssetIdentity;
  platforms: Record<string, TerracottaPlatformPin>;
};

const WIN = {
  classifier: 'windows-x86_64',
  assetName: 'terracotta-0.4.2-windows-x86_64-pkg.tar.gz',
  downloadUrl:
    'https://github.com/burningtnt/Terracotta/releases/download/v0.4.2/terracotta-0.4.2-windows-x86_64-pkg.tar.gz',
  sha256: '07ebe139e3ca5f74576e58b1a96efe59abdfbe148d3f1a49bfdca8b6f70745f0',
  bytes: 8135914,
  executableName: 'terracotta-0.4.2-windows-x86_64.exe',
  executableSha256: '74c10568a7fea9c1d38cf8d2d4ca90baf1517f8e5a26c63d3349db70bc449796'
} as const satisfies TerracottaPlatformPin;

/**
 * Pinned Terracotta v0.4.2 — hashes verified on Grok Bot box against GitHub digests
 * and HMCL terracotta.json SHA-512 for windows pkg/exe. Do not execute until approved.
 */
export const TERRACOTTA_PIN_SET: TerracottaPinSet = {
  version: TERRACOTTA_VERSION,
  tag: 'v0.4.2',
  sourcePage: 'https://github.com/burningtnt/Terracotta/releases/tag/v0.4.2',
  auditedAt: '2026-10-31T07:05:00+08:00',
  reason:
    'Latest stable (2026-02-09). HMCL-dev/HMCL main pins terracotta=0.4.2. Scaffolding invite codes interoperable with HMCL/PCL CE.',
  primary: {
    version: TERRACOTTA_VERSION,
    assetName: WIN.assetName,
    sha256: WIN.sha256,
    downloadUrl: WIN.downloadUrl,
    sourcePage: 'https://github.com/burningtnt/Terracotta/releases/tag/v0.4.2',
    executableName: WIN.executableName,
    executableSha256: WIN.executableSha256
  },
  platforms: {
    'windows-x86_64': WIN,
    'linux-x86_64': {
      classifier: 'linux-x86_64',
      assetName: 'terracotta-0.4.2-linux-x86_64-pkg.tar.gz',
      downloadUrl:
        'https://github.com/burningtnt/Terracotta/releases/download/v0.4.2/terracotta-0.4.2-linux-x86_64-pkg.tar.gz',
      sha256: '675c4fd6c74d49ed8165151ba2be5b6582e0af20fb6d912074543c2484b1e10a',
      bytes: 10165199,
      executableName: 'terracotta-0.4.2-linux-x86_64',
      executableSha256: 'dc8eed0338a1888743ab38468d88b9dd8a60d60c29df072adba7c8d2edaf7937'
    },
    'macos-x86_64': {
      classifier: 'macos-x86_64',
      assetName: 'terracotta-0.4.2-macos-x86_64-pkg.tar.gz',
      downloadUrl:
        'https://github.com/burningtnt/Terracotta/releases/download/v0.4.2/terracotta-0.4.2-macos-x86_64-pkg.tar.gz',
      sha256: '16306157d89423ce79fa901cdb75a6386ec1a9b1bd43a5d47c2c47cf01a16b86',
      bytes: 14738467,
      executableName: 'terracotta-0.4.2-macos-x86_64',
      executableSha256: '07899429515f7646fd6c271acb39a2d3a34d330547b1d2682c2e3311db07aa0a'
    },
    'macos-arm64': {
      classifier: 'macos-arm64',
      assetName: 'terracotta-0.4.2-macos-arm64-pkg.tar.gz',
      downloadUrl:
        'https://github.com/burningtnt/Terracotta/releases/download/v0.4.2/terracotta-0.4.2-macos-arm64-pkg.tar.gz',
      sha256: '13de7f9ce8733971b23493fabbe7e16d480f1e0d16a6265b4861f5a01bbecb60',
      bytes: 12320189,
      executableName: 'terracotta-0.4.2-macos-arm64',
      executableSha256: '14a6cfa98e841c33b552f2291b0637461f37813c0bb3d29c6b56a59cb5e6714a'
    }
  }
};

/** Primary windows-x86_64 pin (never null after 0.4.2 acceptance). */
export const TERRACOTTA_PIN: TerracottaAssetIdentity = TERRACOTTA_PIN_SET.primary;

export function resolveDownloadMirrors(preferMirrorId?: string): KernelDownloadMirror[] {
  const ordered = [TERRACOTTA_DEFAULT_DOWNLOAD, ...TERRACOTTA_MIRROR_CANDIDATES];
  if (!preferMirrorId) return ordered;
  const preferred = ordered.find((m) => m.id === preferMirrorId);
  if (!preferred) return ordered;
  return [preferred, ...ordered.filter((m) => m.id !== preferMirrorId)];
}

export function platformPin(classifier: string): TerracottaPlatformPin | undefined {
  return TERRACOTTA_PIN_SET.platforms[classifier];
}

export function resolveHostPlatformPin(
  platform: string = process.platform,
  arch: string = process.arch
): TerracottaAssetIdentity | null {
  let classifier: string | null = null;
  if (platform === 'win32' && arch === 'x64') classifier = 'windows-x86_64';
  else if (platform === 'linux' && arch === 'x64') classifier = 'linux-x86_64';
  else if (platform === 'darwin' && arch === 'x64') classifier = 'macos-x86_64';
  else if (platform === 'darwin' && arch === 'arm64') classifier = 'macos-arm64';
  if (!classifier) return null;
  const entry = TERRACOTTA_PIN_SET.platforms[classifier];
  if (!entry) return null;
  return {
    version: TERRACOTTA_VERSION,
    assetName: entry.assetName,
    sha256: entry.sha256,
    downloadUrl: entry.downloadUrl,
    sourcePage: TERRACOTTA_PIN_SET.sourcePage,
    executableName: entry.executableName,
    executableSha256: entry.executableSha256
  };
}
