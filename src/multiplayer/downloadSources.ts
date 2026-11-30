/**
 * Terracotta package download source order (CN-first, GitHub last).
 * Every successful HTTP body is SHA-256 checked against the pin before accept.
 */

export type TerracottaDownloadSourceId = 'cnb_cool' | 'gitee' | 'gh_proxy' | 'github';

export type TerracottaDownloadSource = {
  id: TerracottaDownloadSourceId;
  label: string;
  /** Build absolute URL for a release asset. */
  buildUrl: (assetName: string, version: string) => string;
};

/**
 * Product download order:
 * 1. cnb.cool → 2. gitee → 3. gh-proxy.com → 4. GitHub Releases
 */
export const TERRACOTTA_DOWNLOAD_ORDER: readonly TerracottaDownloadSource[] = [
  {
    id: 'cnb_cool',
    label: 'cnb.cool',
    buildUrl: (assetName, version) =>
      `https://cnb.cool/HMCL-Terracotta/Terracotta/-/releases/download/v${version}/${assetName}`
  },
  {
    id: 'gitee',
    label: 'Gitee Releases',
    buildUrl: (assetName, version) =>
      `https://gitee.com/burningtnt/Terracotta/releases/download/v${version}/${assetName}`
  },
  {
    id: 'gh_proxy',
    label: 'gh-proxy.com',
    buildUrl: (assetName, version) =>
      `https://gh-proxy.com/https://github.com/burningtnt/Terracotta/releases/download/v${version}/${assetName}`
  },
  {
    id: 'github',
    label: 'GitHub Releases',
    buildUrl: (assetName, version) =>
      `https://github.com/burningtnt/Terracotta/releases/download/v${version}/${assetName}`
  }
] as const;

export function terracottaDownloadSourceIds(): TerracottaDownloadSourceId[] {
  return TERRACOTTA_DOWNLOAD_ORDER.map((s) => s.id);
}
