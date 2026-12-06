import type { ContentProject } from '../../../../../src/desktop/launcherContentSchemas.js';

export type CachedSearchPage = {
  projects: ContentProject[];
  total: number;
  modrinthOffset?: number;
  curseforgeOffset?: number;
  modrinthExhausted?: boolean;
  curseforgeExhausted?: boolean;
  emittedKeys?: string[];
};

export const cachedSearches = new Map<string, CachedSearchPage>();

export function clearDownloadViewCaches(): void {
  cachedSearches.clear();
}
