import type { ContentKind, ContentVersion } from '../../desktop/launcherContentSchemas.js';

export type RecommendedVersionPick = {
  version: ContentVersion;
  exactMatch: boolean;
  minorMatch: boolean;
};

/** Extract major.minor series (e.g. "1.21.4" -> "1.21", "26.1.2" -> "26.1"). */
export function minorVersionSeries(mcVersion: string | undefined): string {
  if (!mcVersion) return '';
  const match = /^(\d+\.\d+)/.exec(mcVersion.trim());
  return match ? match[1]! : mcVersion.trim();
}

function channelRank(channel?: ContentVersion['releaseChannel']): number {
  if (channel === 'release' || !channel) return 3;
  if (channel === 'beta') return 2;
  return 1;
}

function publishedTimestamp(iso?: string): number {
  if (!iso) return 0;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

/**
 * Picks the best version to install for a target instance:
 * - Prefers exact Minecraft version match (and matching loader for mods)
 * - For shaders & resourcepacks, gracefully falls back to same minor series (1.21.x) or latest cross-version release
 * - Within the same compatibility tier, prefers `release` over `beta` over `alpha`, then newest published date
 */
export function pickRecommendedContentVersion(
  versions: readonly ContentVersion[],
  options: {
    kind: ContentKind;
    minecraftVersion?: string;
    loader?: string;
  }
): RecommendedVersionPick | null {
  if (!versions.length) return null;
  const mc = options.minecraftVersion?.trim() ?? '';
  const series = minorVersionSeries(mc);
  const needLoader = options.kind === 'mod' && Boolean(options.loader) && options.loader !== 'vanilla' && options.loader !== 'unknown';
  const allowCrossVersion = options.kind === 'shader' || options.kind === 'resourcepack';

  const scored: Array<{ version: ContentVersion; compatTier: number; exactMatch: boolean; minorMatch: boolean }> = [];

  for (const version of versions) {
    const loaderOk = !needLoader
      || version.loaders.length === 0
      || version.loaders.includes(options.loader!);
    if (!loaderOk) continue;

    const exactMatch = !mc
      || version.minecraftVersions.length === 0
      || version.minecraftVersions.includes(mc);
    const minorMatch = !exactMatch
      && Boolean(series)
      && version.minecraftVersions.some((v) => minorVersionSeries(v) === series);

    let compatTier = 0;
    if (exactMatch) {
      compatTier = 3;
    } else if (allowCrossVersion && minorMatch) {
      compatTier = 2;
    } else if (allowCrossVersion) {
      compatTier = 1;
    } else {
      continue;
    }

    scored.push({ version, compatTier, exactMatch, minorMatch });
  }

  if (!scored.length) return null;

  scored.sort((a, b) => {
    if (b.compatTier !== a.compatTier) return b.compatTier - a.compatTier;
    const chDiff = channelRank(b.version.releaseChannel) - channelRank(a.version.releaseChannel);
    if (chDiff !== 0) return chDiff;
    return publishedTimestamp(b.version.published) - publishedTimestamp(a.version.published);
  });

  const best = scored[0]!;
  return {
    version: best.version,
    exactMatch: best.exactMatch,
    minorMatch: best.minorMatch
  };
}
