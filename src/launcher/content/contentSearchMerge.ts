import type { ContentProject, ContentProvider, ContentSearchSourceError } from '../../desktop/launcherContentSchemas.js';

const PAGE_LIMIT = 20;

function normalizeSlug(slug: string): string {
  return slug.trim().toLowerCase();
}

function normalizeTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, ' ');
}

function normalizeAuthor(author: string | undefined): string {
  return (author ?? '').trim().toLowerCase();
}

/** Safe cross-platform identity: slug first; title+author only when both sides expose an author. */
export function contentProjectDedupeKey(project: ContentProject): { slug: string; titleAuthor?: string } {
  const slug = normalizeSlug(project.slug);
  const author = normalizeAuthor(project.author);
  const titleAuthor = author ? `${normalizeTitle(project.title)}|${author}` : undefined;
  return { slug, titleAuthor };
}

export type MergedSearchPage = {
  projects: ContentProject[];
  /** How many Modrinth buffer entries were inspected (kept or skipped as dupes). */
  consumedModrinth: number;
  /** How many CurseForge buffer entries were inspected (kept or skipped as dupes). */
  consumedCurseforge: number;
  /** Slug / titleAuthor keys emitted on this page (for cross-page exclude). */
  emittedKeys: string[];
};

export type MergeContentSearchOptions = {
  limit?: number;
  /** Pre-seen identity keys from earlier pages (slug or title|author). */
  excludeKeys?: Iterable<string>;
};

function isDuplicate(
  project: ContentProject,
  seenSlug: Set<string>,
  seenTitleAuthor: Set<string>
): boolean {
  const { slug, titleAuthor } = contentProjectDedupeKey(project);
  if (slug && seenSlug.has(slug)) return true;
  if (titleAuthor && seenTitleAuthor.has(titleAuthor)) return true;
  return false;
}

function remember(
  project: ContentProject,
  seenSlug: Set<string>,
  seenTitleAuthor: Set<string>,
  emittedKeys: string[]
): void {
  const { slug, titleAuthor } = contentProjectDedupeKey(project);
  if (slug) {
    seenSlug.add(slug);
    emittedKeys.push(slug);
  }
  if (titleAuthor) {
    seenTitleAuthor.add(titleAuthor);
    // Included in cross-page excludeKeys; controller keeps a long session window under schema max.
    emittedKeys.push(titleAuthor);
  }
}

/**
 * Interleave two relevance-ordered lists (round-robin), dropping cross-platform
 * duplicates by slug, or by title+author when both entries carry an author.
 * First occurrence wins. Tracks how far each source buffer was consumed so the
 * next page can advance per-source cursors exactly. After the page fills, drains
 * trailing buffer entries that are duplicates of already-emitted identities so
 * cursors do not stop mid duplicate-pair.
 */
export function mergeContentSearchProjectsWithConsumption(
  modrinth: ContentProject[],
  curseforge: ContentProject[],
  limitOrOptions: number | MergeContentSearchOptions = PAGE_LIMIT
): MergedSearchPage {
  const options: MergeContentSearchOptions = typeof limitOrOptions === 'number'
    ? { limit: limitOrOptions }
    : limitOrOptions;
  const limit = options.limit ?? PAGE_LIMIT;
  const seenSlug = new Set<string>();
  const seenTitleAuthor = new Set<string>();
  for (const key of options.excludeKeys ?? []) {
    if (key.includes('|')) seenTitleAuthor.add(key);
    else seenSlug.add(key);
  }
  const out: ContentProject[] = [];
  const emittedKeys: string[] = [];
  let i = 0;
  let j = 0;

  const tryPush = (project: ContentProject): void => {
    if (out.length >= limit) return;
    if (isDuplicate(project, seenSlug, seenTitleAuthor)) return;
    remember(project, seenSlug, seenTitleAuthor, emittedKeys);
    out.push(project);
  };

  while (out.length < limit && (i < modrinth.length || j < curseforge.length)) {
    if (i < modrinth.length) {
      tryPush(modrinth[i]!);
      i += 1;
    }
    if (out.length >= limit) break;
    if (j < curseforge.length) {
      tryPush(curseforge[j]!);
      j += 1;
    }
  }

  // Drain trailing duplicates so the next page does not restart mid duplicate-pair.
  let draining = true;
  while (draining) {
    draining = false;
    if (i < modrinth.length && isDuplicate(modrinth[i]!, seenSlug, seenTitleAuthor)) {
      i += 1;
      draining = true;
    }
    if (j < curseforge.length && isDuplicate(curseforge[j]!, seenSlug, seenTitleAuthor)) {
      j += 1;
      draining = true;
    }
  }

  return { projects: out, consumedModrinth: i, consumedCurseforge: j, emittedKeys };
}

/** @deprecated Prefer mergeContentSearchProjectsWithConsumption for paging. */
export function mergeContentSearchProjects(
  modrinth: ContentProject[],
  curseforge: ContentProject[]
): ContentProject[] {
  return mergeContentSearchProjectsWithConsumption(modrinth, curseforge).projects;
}

export function contentSearchSourceErrorMessage(error: unknown, provider: ContentProvider): string {
  if (error && typeof error === 'object' && 'message' in error && typeof (error as { message: unknown }).message === 'string') {
    const message = (error as { message: string }).message.trim();
    if (message) return message;
  }
  return provider === 'modrinth'
    ? 'Modrinth 暂时不可用，请稍后重试。'
    : 'CurseForge 暂时不可用，请稍后重试。';
}

export function summarizeMergedSearchTotals(
  modrinthTotal: number | undefined,
  curseforgeTotal: number | undefined
): number {
  const parts = [modrinthTotal, curseforgeTotal].filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0);
  if (!parts.length) return 0;
  return parts.reduce((sum, value) => sum + value, 0);
}

export { PAGE_LIMIT as MERGED_CONTENT_SEARCH_PAGE_LIMIT };
export type { ContentSearchSourceError };
