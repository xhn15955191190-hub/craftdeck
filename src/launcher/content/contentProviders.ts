import { z } from 'zod';
import {
  contentProjectDetailSchema,
  contentSearchSchema,
  contentTranslateSchema,
  contentVersionsSchema,
  type ContentFile,
  type ContentGalleryImage,
  type ContentKind,
  type ContentProjectDetail,
  type ContentProjectDetailRequest,
  type ContentProvider,
  type ContentSearchRequest,
  type ContentSearchResult,
  type ContentSideSupport,
  type ContentTranslateRequest,
  type ContentTranslateResult,
  type ContentVersion,
  type ContentVersionsRequest
} from '../../desktop/launcherContentSchemas.js';
import { ContentTranslator } from './contentTranslator.js';
import { ContentError, fetchContentJson, fetchContentJsonPost, safeRelativeContentPath } from './contentHttp.js';
import { contentApiUrl, OFFICIAL_KEY_REQUIRED_AFTER_MIRROR, MIRROR_AND_OFFICIAL_UNAVAILABLE } from './contentMirror.js';
import {
  contentSearchSourceErrorMessage,
  mergeContentSearchProjectsWithConsumption,
  MERGED_CONTENT_SEARCH_PAGE_LIMIT,
  summarizeMergedSearchTotals
} from './contentSearchMerge.js';
import {
  containsChinese,
  displayMcmodTitle,
  lookupMcmodProject,
  mcmodPageUrl,
  resolveMcmodSearchQueries,
  type McmodCatalog,
  type McmodKind
} from './mcmodCatalog.js';
import { loadBundledMcmodFixtures, loadMcmodCatalog } from './mcmodCatalogLoader.js';
import { resolveMcimOrigin } from './contentMcimTestBase.js';

const strings = z.array(z.string().max(200)).max(2000);
const modrinthVersionSchema = z.object({ id: z.string(), project_id: z.string(), name: z.string(), version_number: z.string(),
  date_published: z.string(), version_type: z.enum(['release', 'beta', 'alpha']).optional(), game_versions: strings, loaders: strings,
  files: z.array(z.object({ filename: z.string(), url: z.string(), hashes: z.object({ sha1: z.string().optional(), sha512: z.string().optional() }),
    size: z.number().int().positive(), primary: z.boolean().default(false) })).min(1).max(256),
  dependencies: z.array(z.object({ project_id: z.string().nullable().optional(), version_id: z.string().nullable().optional(),
    dependency_type: z.enum(['required', 'optional', 'incompatible', 'embedded']) })).max(512)
});
const curseFileSchema = z.object({ id: z.number().int().positive(), modId: z.number().int().positive(), displayName: z.string(), fileName: z.string(),
  fileDate: z.string(), fileLength: z.number().int().positive(), downloadUrl: z.string().nullable().optional(), gameVersions: strings,
  hashes: z.array(z.object({ value: z.string(), algo: z.number() })).max(10),
  dependencies: z.array(z.object({ modId: z.number().int().positive(), relationType: z.number().int() })).max(512) });

export class ContentProviderClient {
  private readonly fetcher: typeof fetch;
  private readonly translator: ContentTranslator;
  private mcmodCatalog?: McmodCatalog;
  private mcmodCatalogPromise?: Promise<McmodCatalog>;
  private mcmodCatalogSource?: 'cache' | 'fixture' | 'network';
  private mcmodCatalogRetryAfter = 0;
  private bundledFixturePromise?: Promise<McmodCatalog>;
  private readonly translationCache = new Map<string, string>();
  private readonly searchCache = new Map<string, { result: ContentSearchResult; at: number }>();
  private readonly detailCache = new Map<string, { detail: ContentProjectDetail; at: number }>();
  constructor(private readonly options: {
    fetch?: typeof fetch;
    readCurseForgeKey?: () => Promise<string | undefined>;
    /** Optional MC百科 catalog override (tests / preloaded cache). */
    mcmodCatalog?: McmodCatalog | (() => Promise<McmodCatalog | { catalog: McmodCatalog; source?: 'cache' | 'fixture' | 'network' }>);
    /** Cache dir for HMCL mcmod catalog when no override is supplied. */
    mcmodCatalogCacheDirectory?: string;
  } = {}) {
    this.fetcher = options.fetch ?? fetch;
    this.translator = new ContentTranslator({ fetch: this.fetcher });
  }

  /** Translate resource detail body, summary, and gallery captions into Chinese (cached, multi-source fallback). */
  async translateDetail(input: ContentTranslateRequest, signal?: AbortSignal): Promise<ContentTranslateResult> {
    const request = contentTranslateSchema.parse(input);
    const [summaryRes, bodyRes, captionsRes] = await Promise.all([
      request.summary ? this.translator.translateMarkdown(request.summary, signal) : Promise.resolve(undefined),
      request.body ? this.translator.translateMarkdown(request.body, signal) : Promise.resolve(undefined),
      request.captions?.length ? this.translator.translateShortList(request.captions, signal) : Promise.resolve(undefined)
    ]);
    const translated =
      (summaryRes !== undefined && summaryRes.provider !== 'none')
      || (bodyRes !== undefined && bodyRes.provider !== 'none')
      || Boolean(captionsRes && captionsRes.some((c, i) => c !== request.captions?.[i]));
    return {
      ...(summaryRes !== undefined ? { summary: summaryRes.translated } : {}),
      ...(bodyRes !== undefined ? { body: bodyRes.translated } : {}),
      ...(captionsRes !== undefined ? { captions: captionsRes } : {}),
      translated
    };
  }

  /** Pre-warm the MC百科 Chinese title index in the background. */
  async preloadLocalization(): Promise<void> {
    await this.getMcmodCatalog(false).catch(() => undefined);
  }

  async projectKind(provider: ContentProvider, projectId: string, signal?: AbortSignal): Promise<ContentKind> {
    if (provider === 'modrinth') {
      const value = await this.json('modrinth', `/v2/project/${encodeURIComponent(projectId)}`, signal,
        (raw) => z.object({ project_type: z.enum(['mod', 'modpack', 'resourcepack', 'shader', 'datapack']) }).parse(raw));
      return value.project_type;
    }
    const value = await this.json('curseforge', `/v1/mods/${curseId(projectId)}`, signal,
      (raw) => z.object({ data: z.object({ classId: z.number() }) }).parse(raw));
    const kind = ({ 6: 'mod', 4471: 'modpack', 12: 'resourcepack', 6552: 'shader', 6945: 'datapack' } as Record<number, ContentKind>)[value.data.classId];
    if (!kind) throw new ContentError('content_kind_unsupported', '该项目的资源类型尚未支持。');
    return kind;
  }


  private async getMcmodCatalog(forceRefresh = false): Promise<McmodCatalog> {
    if (this.mcmodCatalog && !(forceRefresh && this.mcmodCatalogSource === 'fixture' && Date.now() >= this.mcmodCatalogRetryAfter)) {
      return this.mcmodCatalog;
    }
    if (forceRefresh) {
      this.mcmodCatalog = undefined;
      this.mcmodCatalogPromise = undefined;
      this.mcmodCatalogSource = undefined;
    }
    this.mcmodCatalogPromise ??= (async () => {
      if (this.options.mcmodCatalog) {
        const value = typeof this.options.mcmodCatalog === 'function' ? await this.options.mcmodCatalog() : this.options.mcmodCatalog;
        if (value && typeof value === 'object' && 'catalog' in value) {
          this.mcmodCatalogSource = value.source ?? 'network';
          this.mcmodCatalogRetryAfter = this.mcmodCatalogSource === 'fixture' ? Date.now() + 5 * 60_000 : 0;
          return value.catalog;
        }
        this.mcmodCatalogSource = 'network';
        this.mcmodCatalogRetryAfter = 0;
        return value as McmodCatalog;
      }
      if (this.options.mcmodCatalogCacheDirectory) {
        const loaded = await loadMcmodCatalog({
          cacheDirectory: this.options.mcmodCatalogCacheDirectory,
          fetch: this.fetcher
        });
        this.mcmodCatalogSource = loaded.source;
        this.mcmodCatalogRetryAfter = loaded.source === 'fixture' ? Date.now() + 5 * 60_000 : 0;
        return loaded.catalog;
      }
      this.mcmodCatalogSource = 'fixture';
      this.mcmodCatalogRetryAfter = Date.now() + 5 * 60_000;
      return loadBundledMcmodFixtures();
    })();
    this.mcmodCatalog = await this.mcmodCatalogPromise;
    return this.mcmodCatalog;
  }

  private enrichProjectWithMcmod(project: ContentSearchResult['projects'][number], catalog: McmodCatalog): ContentSearchResult['projects'][number] {
    const hit = lookupMcmodProject(catalog, project);
    const cacheKey = `${project.provider}:${project.id}`;
    const chineseDescription = project.chineseDescription ?? this.translationCache.get(cacheKey);
    if (!hit && !chineseDescription) return project;
    return {
      ...project,
      ...(hit ? { chineseTitle: displayMcmodTitle(hit), ...(hit.mcmod ? { mcmodUrl: mcmodPageUrl(hit) } : {}) } : {}),
      ...(chineseDescription ? { chineseDescription } : {}),
      title: project.title
    };
  }

  /**
   * Localize already-installed mods, resourcepacks, and shaderpacks with Chinese titles & summaries
   * from MC百科 (bundled + cached live catalog) and MCIM translations. Never blocks on slow network.
   */
  async localizeInstalledContent(
    items: Array<{
      key: string;
      kind: 'mod' | 'resourcepack' | 'shader';
      fileName: string;
      modIds?: string[];
      displayName?: string;
      guessedName?: string;
      provider?: 'modrinth' | 'curseforge';
      projectId?: string;
    }>
  ): Promise<Map<string, { chineseTitle?: string; chineseDescription?: string; mcmodUrl?: string }>> {
    const out = new Map<string, { chineseTitle?: string; chineseDescription?: string; mcmodUrl?: string }>();
    if (!items.length) return out;

    let catalog = this.mcmodCatalog;
    if (!catalog) {
      this.bundledFixturePromise ??= loadBundledMcmodFixtures().catch(() => ({ mods: [], modpacks: [], shaders: [], resourcepacks: [] }));
      catalog = await this.bundledFixturePromise;
      // Warm full HMCL/MC百科 catalog in background for subsequent refreshes without delaying UI list render
      void this.getMcmodCatalog().catch(() => undefined);
    }

    // Best-effort MCIM description fetch for managed items whose provider+projectId are known
    const managedProjects = items
      .filter((item): item is typeof item & { provider: 'modrinth' | 'curseforge'; projectId: string } =>
        Boolean(item.provider && item.projectId && !this.translationCache.has(`${item.provider}:${item.projectId}`)))
      .map((item) => ({
        provider: item.provider,
        id: item.projectId,
        slug: item.projectId,
        title: item.displayName || item.guessedName || item.fileName,
        description: '',
        kind: item.kind,
        downloads: 0,
        website: ''
      }));
    if (managedProjects.length > 0) {
      await this.populateMcimTranslations(managedProjects, AbortSignal.timeout(1_500)).catch(() => undefined);
    }

    const cleanStem = (raw: string): string =>
      raw
        .replace(/\.disabled$/i, '')
        .replace(/\.(jar|zip)$/i, '')
        .replace(/[\s+_-]+(?:mc|fabric|forge|neoforge|quilt)?[vr]?\d+(?:\.\d+)*.*$/i, '')
        .replace(/[_-]+/g, ' ')
        .trim();

    for (const item of items) {
      const cleanedFile = cleanStem(item.fileName);
      const hit =
        lookupMcmodProject(catalog, {
          id: item.projectId,
          slug: item.modIds?.[0] || item.guessedName || cleanedFile,
          title: item.displayName || item.guessedName || cleanedFile,
          modIds: item.modIds,
          kind: item.kind
        })
        ?? (cleanedFile && cleanedFile !== item.displayName
          ? lookupMcmodProject(catalog, { slug: cleanedFile, title: cleanedFile, kind: item.kind })
          : undefined);

      const cacheKey = item.provider && item.projectId ? `${item.provider}:${item.projectId}` : '';
      const chineseDescription = cacheKey ? this.translationCache.get(cacheKey) : undefined;
      const chineseTitle = hit ? displayMcmodTitle(hit) : undefined;
      const mcmodUrl = hit?.mcmod ? mcmodPageUrl(hit) : undefined;
      if (chineseTitle || chineseDescription || mcmodUrl) {
        out.set(item.key, {
          ...(chineseTitle ? { chineseTitle } : {}),
          ...(chineseDescription ? { chineseDescription } : {}),
          ...(mcmodUrl ? { mcmodUrl } : {})
        });
      }
    }
    return out;
  }

  /** Batch-translate project descriptions into Chinese via MCIM (supports mods, modpacks, shaders & resourcepacks). */
  private async populateMcimTranslations(
    projects: ContentSearchResult['projects'],
    signal?: AbortSignal
  ): Promise<void> {
    if (!projects.length) return;
    const modrinthIds = [...new Set(
      projects
        .filter((p) => p.provider === 'modrinth' && !p.chineseDescription && !this.translationCache.has(`modrinth:${p.id}`) && !containsChinese(p.description))
        .map((p) => p.id)
    )];
    const curseforgeIds = [...new Set(
      projects
        .filter((p) => p.provider === 'curseforge' && !p.chineseDescription && !this.translationCache.has(`curseforge:${p.id}`) && !containsChinese(p.description))
        .map((p) => Number(p.id))
        .filter((id) => Number.isInteger(id) && id > 0)
    )];
    if (!modrinthIds.length && !curseforgeIds.length) return;

    const origin = resolveMcimOrigin();
    const timeout = AbortSignal.timeout(2_500);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const tasks: Promise<void>[] = [];

    if (modrinthIds.length) {
      tasks.push((async () => {
        try {
          const raw = await fetchContentJsonPost(
            this.fetcher,
            `${origin}/translate/modrinth`,
            { project_ids: modrinthIds },
            {},
            combined
          );
          if (Array.isArray(raw)) {
            for (const entry of raw) {
              if (entry && typeof entry.project_id === 'string' && typeof entry.translated === 'string' && entry.translated.trim()) {
                this.translationCache.set(`modrinth:${entry.project_id}`, entry.translated.trim());
              }
            }
          }
        } catch {
          /* best-effort translation; never break search */
        }
      })());
    }
    if (curseforgeIds.length) {
      tasks.push((async () => {
        try {
          const raw = await fetchContentJsonPost(
            this.fetcher,
            `${origin}/translate/curseforge`,
            { modids: curseforgeIds },
            {},
            combined
          );
          if (Array.isArray(raw)) {
            for (const entry of raw) {
              const id = entry?.modid ?? entry?.modId;
              if ((typeof id === 'number' || typeof id === 'string') && typeof entry.translated === 'string' && entry.translated.trim()) {
                this.translationCache.set(`curseforge:${String(id)}`, entry.translated.trim());
              }
            }
          }
        } catch {
          /* best-effort translation; never break search */
        }
      })());
    }
    await Promise.allSettled(tasks);
  }

  async search(input: ContentSearchRequest, signal?: AbortSignal): Promise<ContentSearchResult> {
    const request = contentSearchSchema.parse(input);
    const cacheKey = JSON.stringify([
      request.provider,
      request.kind,
      request.query.trim().toLowerCase(),
      request.minecraftVersion ?? '',
      request.loader ?? '',
      request.sortBy ?? 'downloads',
      request.category ?? '',
      request.offset,
      request.modrinthOffset ?? 0,
      request.curseforgeOffset ?? 0
    ]);
    const cached = this.searchCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 3 * 60_000 && !request.excludeKeys?.length) {
      return structuredClone(cached.result);
    }

    let catalog: McmodCatalog | undefined;
    const chineseQuery = containsChinese(request.query);
    try {
      // Chinese queries need the catalog for alias translation. For non-Chinese or empty browse queries,
      // use the already-loaded catalog or instant offline fixtures immediately (never block on network!).
      if (chineseQuery) {
        catalog = await this.getMcmodCatalog(this.mcmodCatalogSource === 'fixture');
      } else if (this.mcmodCatalog) {
        catalog = this.mcmodCatalog;
      } else {
        this.bundledFixturePromise ??= loadBundledMcmodFixtures().catch(() => ({ mods: [], modpacks: [], shaders: [], resourcepacks: [] }));
        catalog = await this.bundledFixturePromise;
        void this.getMcmodCatalog().catch(() => undefined);
      }
    } catch (error) {
      if (chineseQuery) throw error;
      catalog = undefined;
    }
    const kindKey: McmodKind | 'all' =
      request.kind === 'mod' || request.kind === 'modpack' || request.kind === 'shader' || request.kind === 'resourcepack'
        ? request.kind
        : 'all';
    const queries = catalog ? resolveMcmodSearchQueries(catalog, request.query, kindKey) : [request.query];
    const primary = { ...request, query: queries[0] ?? request.query };
    let result: ContentSearchResult;
    if (primary.provider === 'all') result = await this.searchMerged(primary, signal);
    else if (primary.provider === 'modrinth') result = await this.searchModrinth(primary, signal);
    else result = await this.searchCurseForge(primary, signal);
    // If Chinese query mapped to an English alias that returned nothing, try remaining aliases.
    if (!result.projects.length && queries.length > 1) {
      for (const query of queries.slice(1)) {
        const next = { ...request, query };
        const page = primary.provider === 'all' ? await this.searchMerged(next, signal)
          : primary.provider === 'modrinth' ? await this.searchModrinth(next, signal)
          : await this.searchCurseForge(next, signal);
        if (page.projects.length) { result = page; break; }
      }
    }
    // Enrich ALL results (mods, modpacks, shaders, resourcepacks) with MCIM Chinese descriptions + MC百科 Chinese titles
    await this.populateMcimTranslations(result.projects, signal);
    if (catalog || this.translationCache.size > 0) {
      const effectiveCatalog = catalog ?? { mods: [], modpacks: [], shaders: [], resourcepacks: [] };
      result = { ...result, projects: result.projects.map(project => this.enrichProjectWithMcmod(project, effectiveCatalog)) };
    }
    if (!request.excludeKeys?.length && !result.sourceErrors?.length) {
      if (this.searchCache.size > 60) {
        const oldest = this.searchCache.keys().next().value;
        if (oldest) this.searchCache.delete(oldest);
      }
      this.searchCache.set(cacheKey, { result: structuredClone(result), at: Date.now() });
    }
    return result;
  }

  private async searchMerged(
    request: ReturnType<typeof contentSearchSchema.parse>,
    signal?: AbortSignal
  ): Promise<ContentSearchResult> {
    const limit = MERGED_CONTENT_SEARCH_PAGE_LIMIT;
    let mrOffset = request.modrinthOffset ?? 0;
    let cfOffset = request.curseforgeOffset ?? 0;
    const displayOffset = request.offset;
    const excludeKeys = request.excludeKeys;
    const accumulatedErrors = new Map<'modrinth' | 'curseforge', string>();
    let projects: ContentSearchResult['projects'] = [];
    let emittedKeys: string[] = [];
    let modrinthTotal: number | undefined;
    let curseforgeTotal: number | undefined;
    let modrinthExhausted = false;
    let curseforgeExhausted = false;
    let lastModrinthOk = false;
    let lastCurseforgeOk = false;

    // Refill when a fetch page collapses to an empty merged page because every
    // buffer entry was already excluded — otherwise the UI stops mid-stream.
    type MergedSearchPage = Pick<ContentSearchResult, 'projects' | 'total' | 'offset' | 'limit'>;
    const emptyPage = (offset: number, total: number): MergedSearchPage => ({
      projects: [], total, offset, limit
    });
    for (let attempt = 0; attempt < 6; attempt += 1) {
      // Snapshot loop-carried totals so Promise.allSettled does not circularly
      // depend on bindings assigned from its own settled results (TS7022).
      const mrTotalSnapshot = modrinthTotal ?? 0;
      const cfTotalSnapshot = curseforgeTotal ?? 0;
      const mrDone = modrinthExhausted;
      const cfDone = curseforgeExhausted;
      const pageTasks: [Promise<MergedSearchPage>, Promise<MergedSearchPage>] = [
        mrDone
          ? Promise.resolve(emptyPage(mrOffset, mrTotalSnapshot))
          : this.searchModrinth({ ...request, provider: 'modrinth', offset: mrOffset }, signal),
        cfDone
          ? Promise.resolve(emptyPage(cfOffset, cfTotalSnapshot))
          : this.searchCurseForge({ ...request, provider: 'curseforge', offset: cfOffset }, signal)
      ];
      const settledPages = await Promise.allSettled(pageTasks);
      const modrinthOutcome: PromiseSettledResult<MergedSearchPage> = settledPages[0]!;
      const curseforgeOutcome: PromiseSettledResult<MergedSearchPage> = settledPages[1]!;

      if (modrinthOutcome.status === 'rejected') {
        if (isAbortError(modrinthOutcome.reason) || signal?.aborted) throw modrinthOutcome.reason;
        accumulatedErrors.set('modrinth', contentSearchSourceErrorMessage(modrinthOutcome.reason, 'modrinth'));
        lastModrinthOk = false;
        modrinthExhausted = true;
      } else {
        lastModrinthOk = true;
        modrinthTotal = modrinthOutcome.value.total;
      }
      if (curseforgeOutcome.status === 'rejected') {
        if (isAbortError(curseforgeOutcome.reason) || signal?.aborted) throw curseforgeOutcome.reason;
        accumulatedErrors.set('curseforge', contentSearchSourceErrorMessage(curseforgeOutcome.reason, 'curseforge'));
        lastCurseforgeOk = false;
        curseforgeExhausted = true;
      } else {
        lastCurseforgeOk = true;
        curseforgeTotal = curseforgeOutcome.value.total;
      }

      const modrinthProjects: ContentSearchResult['projects'] = modrinthOutcome.status === 'fulfilled' ? modrinthOutcome.value.projects : [];
      const curseforgeProjects: ContentSearchResult['projects'] = curseforgeOutcome.status === 'fulfilled' ? curseforgeOutcome.value.projects : [];

      if (!modrinthProjects.length && !curseforgeProjects.length && accumulatedErrors.size === 2 && attempt === 0) {
        throw new ContentError('content_search_unavailable', 'Modrinth 与 CurseForge 都暂时不可用，请稍后重试。');
      }

      const merged = mergeContentSearchProjectsWithConsumption(modrinthProjects, curseforgeProjects, {
        limit,
        excludeKeys
      });
      mrOffset += merged.consumedModrinth;
      cfOffset += merged.consumedCurseforge;
      projects = merged.projects;
      emittedKeys = merged.emittedKeys;

      modrinthExhausted = modrinthExhausted
        || !lastModrinthOk
        || (typeof modrinthTotal === 'number' && mrOffset >= modrinthTotal)
        || (merged.consumedModrinth >= modrinthProjects.length && modrinthProjects.length < limit);
      curseforgeExhausted = curseforgeExhausted
        || !lastCurseforgeOk
        || (typeof curseforgeTotal === 'number' && cfOffset >= curseforgeTotal)
        || (merged.consumedCurseforge >= curseforgeProjects.length && curseforgeProjects.length < limit);

      if (projects.length > 0 || (modrinthExhausted && curseforgeExhausted)) break;
      if (!modrinthProjects.length && !curseforgeProjects.length) break;
    }

    const sourceErrors: Array<{ provider: 'modrinth' | 'curseforge'; message: string }> = [...accumulatedErrors.entries()]
      .map(([provider, message]) => ({ provider, message }));

    return {
      offset: displayOffset,
      limit,
      total: summarizeMergedSearchTotals(modrinthTotal, curseforgeTotal),
      projects,
      modrinthOffset: mrOffset,
      curseforgeOffset: cfOffset,
      modrinthExhausted,
      curseforgeExhausted,
      emittedKeys,
      ...(sourceErrors.length ? { sourceErrors } : {})
    };
  }

  private async searchModrinth(
    request: ReturnType<typeof contentSearchSchema.parse>,
    signal?: AbortSignal
  ): Promise<ContentSearchResult> {
    const facets = [[`project_type:${request.kind}`]];
    if (request.minecraftVersion) facets.push([`versions:${request.minecraftVersion}`]);
    if (request.loader && request.kind === 'mod') facets.push([`categories:${request.loader}`]);
    if (request.category?.trim()) facets.push([`categories:${request.category.trim().toLowerCase()}`]);
    const index = request.sortBy === 'updated' ? 'updated' : request.sortBy === 'newest' ? 'newest' : 'downloads';
    const query = new URLSearchParams({ query: request.query, facets: JSON.stringify(facets), index, limit: '20', offset: String(request.offset) });
    const data = await this.json('modrinth', `/v2/search?${query}`, signal, (raw) => z.object({ offset: z.number(), total_hits: z.number(), limit: z.number(), hits: z.array(z.object({
      project_id: z.string(), slug: z.string(), title: z.string(), description: z.string(), project_type: z.string(), downloads: z.number(),
      author: z.string().optional(),
      icon_url: z.string().nullable().optional()
    })).max(100) }).parse(raw));
    return { offset: data.offset, total: data.total_hits, limit: data.limit, projects: data.hits.map(project => {
      const iconUrl = safeImageUrl(project.icon_url);
      return {
        provider: 'modrinth' as const, id: project.project_id, slug: project.slug, title: project.title, description: project.description,
        downloads: project.downloads, kind: request.kind, website: `https://modrinth.com/${request.kind}/${encodeURIComponent(project.slug)}`,
        ...(project.author ? { author: project.author } : {}),
        ...(iconUrl ? { iconUrl } : {})
      };
    }) };
  }

  private async searchCurseForge(
    request: ReturnType<typeof contentSearchSchema.parse>,
    signal?: AbortSignal
  ): Promise<ContentSearchResult> {
    const sortField = request.sortBy === 'updated' ? '3' : request.sortBy === 'newest' ? '11' : '2';
    const query = new URLSearchParams({ gameId: '432', classId: String({ mod: 6, modpack: 4471, resourcepack: 12, shader: 6552, datapack: 6945 }[request.kind]),
      searchFilter: request.query, pageSize: '20', index: String(request.offset), sortField, sortOrder: 'desc' });
    if (request.minecraftVersion) query.set('gameVersion', request.minecraftVersion);
    if (request.loader && request.kind === 'mod') query.set('modLoaderType', String({ forge: 1, fabric: 4, quilt: 5, vanilla: 0, neoforge: 6 }[request.loader]));
    const data = await this.json('curseforge', `/v1/mods/search?${query}`, signal, (raw) => z.object({ data: z.array(z.object({ id: z.number(), slug: z.string(), name: z.string(), summary: z.string(), downloadCount: z.number(),
      links: z.object({ websiteUrl: z.string() }),
      authors: z.array(z.object({ name: z.string() })).max(32).optional(),
      logo: z.object({ thumbnailUrl: z.string().nullable().optional(), url: z.string().nullable().optional() }).nullable().optional()
    })).max(100), pagination: z.object({ index: z.number(), pageSize: z.number(), totalCount: z.number() })
    }).parse(raw));
    return { offset: data.pagination.index, limit: data.pagination.pageSize, total: data.pagination.totalCount,
      projects: data.data.map(project => {
        const iconUrl = safeImageUrl(project.logo?.thumbnailUrl ?? project.logo?.url);
        return {
          provider: 'curseforge' as const, id: String(project.id), slug: project.slug, title: project.name,
          description: project.summary, downloads: project.downloadCount, kind: request.kind, website: project.links.websiteUrl,
          ...(project.authors?.[0]?.name ? { author: project.authors[0].name } : {}),
          ...(iconUrl ? { iconUrl } : {})
        };
      }) };
  }

  async projectDetail(input: ContentProjectDetailRequest, signal?: AbortSignal): Promise<ContentProjectDetail> {
    const request = contentProjectDetailSchema.parse(input);
    const cacheKey = `${request.provider}:${request.projectId}`;
    const cached = this.detailCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 5 * 60_000) {
      return structuredClone(cached.detail);
    }

    let detail: ContentProjectDetail;
    if (request.provider === 'modrinth') {
      const raw = await this.json('modrinth', `/v2/project/${encodeURIComponent(request.projectId)}`, signal, (value) => z.object({
        id: z.string(),
        slug: z.string(),
        title: z.string(),
        description: z.string().default(''),
        body: z.string().nullable().optional(),
        project_type: z.enum(['mod', 'modpack', 'resourcepack', 'shader', 'datapack']),
        downloads: z.number().default(0),
        followers: z.number().optional(),
        published: z.string().optional(),
        updated: z.string().optional(),
        categories: z.array(z.string()).max(64).default([]),
        additional_categories: z.array(z.string()).max(64).optional(),
        game_versions: z.array(z.string()).max(500).default([]),
        loaders: z.array(z.string()).max(32).default([]),
        client_side: z.string().optional(),
        server_side: z.string().optional(),
        icon_url: z.string().nullable().optional(),
        source_url: z.string().nullable().optional(),
        issues_url: z.string().nullable().optional(),
        wiki_url: z.string().nullable().optional(),
        discord_url: z.string().nullable().optional(),
        license: z.object({ id: z.string().optional(), name: z.string().optional() }).nullable().optional(),
        gallery: z.array(z.object({
          url: z.string(),
          title: z.string().nullable().optional(),
          description: z.string().nullable().optional(),
          featured: z.boolean().optional()
        })).max(30).optional()
      }).parse(value));

      const website = `https://modrinth.com/${raw.project_type}/${encodeURIComponent(raw.slug)}`;
      const iconUrl = safeImageUrl(raw.icon_url);
      const gallery: ContentGalleryImage[] = (raw.gallery ?? [])
        .map((item) => {
          const url = safeImageUrl(item.url);
          if (!url) return null;
          return {
            url,
            ...(item.title ? { title: item.title } : {}),
            ...(item.description ? { description: item.description } : {}),
            ...(item.featured ? { featured: true } : {})
          };
        })
        .filter((item): item is ContentGalleryImage => Boolean(item));
      const categories = [...new Set([...raw.categories, ...(raw.additional_categories ?? [])])];
      detail = {
        provider: 'modrinth',
        id: raw.id,
        slug: raw.slug,
        title: raw.title,
        description: raw.description,
        body: (raw.body ?? '').trim().slice(0, 24000),
        kind: raw.project_type,
        downloads: raw.downloads,
        ...(raw.followers !== undefined ? { followers: raw.followers } : {}),
        ...(raw.published ? { published: raw.published } : {}),
        ...(raw.updated ? { updated: raw.updated } : {}),
        website,
        ...(iconUrl ? { iconUrl } : {}),
        authors: [],
        categories,
        gameVersions: raw.game_versions,
        loaders: raw.loaders,
        clientSide: normalizeSideSupport(raw.client_side),
        serverSide: normalizeSideSupport(raw.server_side),
        ...(raw.license?.name || raw.license?.id ? { license: raw.license.name || raw.license.id } : {}),
        links: {
          website,
          ...(safeHttpsUrl(raw.source_url) ? { source: safeHttpsUrl(raw.source_url) } : {}),
          ...(safeHttpsUrl(raw.issues_url) ? { issues: safeHttpsUrl(raw.issues_url) } : {}),
          ...(safeHttpsUrl(raw.wiki_url) ? { wiki: safeHttpsUrl(raw.wiki_url) } : {}),
          ...(safeHttpsUrl(raw.discord_url) ? { discord: safeHttpsUrl(raw.discord_url) } : {})
        },
        gallery
      };
    } else {
      const id = curseId(request.projectId);
      const [modRes, descRes] = await Promise.all([
        this.json('curseforge', `/v1/mods/${id}`, signal, (value) => z.object({
          data: z.object({
            id: z.number(),
            classId: z.number().optional(),
            slug: z.string(),
            name: z.string(),
            summary: z.string().default(''),
            downloadCount: z.number().default(0),
            dateCreated: z.string().optional(),
            dateModified: z.string().optional(),
            links: z.object({
              websiteUrl: z.string().optional(),
              wikiUrl: z.string().nullable().optional(),
              issuesUrl: z.string().nullable().optional(),
              sourceUrl: z.string().nullable().optional()
            }).optional(),
            authors: z.array(z.object({ name: z.string() })).max(32).optional(),
            categories: z.array(z.object({ name: z.string() })).max(64).optional(),
            logo: z.object({ url: z.string().nullable().optional(), thumbnailUrl: z.string().nullable().optional() }).nullable().optional(),
            screenshots: z.array(z.object({
              url: z.string().nullable().optional(),
              thumbnailUrl: z.string().nullable().optional(),
              title: z.string().nullable().optional(),
              description: z.string().nullable().optional()
            })).max(30).optional(),
            latestFilesIndexes: z.array(z.object({
              gameVersion: z.string().optional(),
              modLoader: z.number().nullable().optional()
            })).max(200).optional()
          })
        }).parse(value)),
        this.json('curseforge', `/v1/mods/${id}/description`, signal, (value) => z.object({
          data: z.string().nullable().optional()
        }).parse(value)).catch(() => ({ data: '' }))
      ]);

      const d = modRes.data;
      const kindMap: Record<number, ContentKind> = { 6: 'mod', 4471: 'modpack', 12: 'resourcepack', 6552: 'shader', 6945: 'datapack' };
      const kind: ContentKind = (d.classId ? kindMap[d.classId] : undefined) ?? request.kind ?? 'mod';
      const website = safeHttpsUrl(d.links?.websiteUrl) ?? `https://www.curseforge.com/projects/${encodeURIComponent(String(d.id))}`;
      const authors = [...new Set((d.authors ?? []).map((a) => a.name).filter(Boolean))];
      const iconUrl = safeImageUrl(d.logo?.thumbnailUrl ?? d.logo?.url);
      const loaderMap: Record<number, string> = { 1: 'forge', 4: 'fabric', 5: 'quilt', 6: 'neoforge' };
      const gameVersions = [...new Set((d.latestFilesIndexes ?? []).map((item) => item.gameVersion).filter((v): v is string => Boolean(v)))];
      const loaders = [...new Set((d.latestFilesIndexes ?? []).map((item) => (item.modLoader ? loaderMap[item.modLoader] : undefined)).filter((v): v is string => Boolean(v)))];
      const gallery: ContentGalleryImage[] = (d.screenshots ?? [])
        .map((item) => {
          const url = safeImageUrl(item.url ?? item.thumbnailUrl);
          const thumbnailUrl = safeImageUrl(item.thumbnailUrl);
          if (!url) return null;
          return {
            url,
            ...(thumbnailUrl ? { thumbnailUrl } : {}),
            ...(item.title ? { title: item.title } : {}),
            ...(item.description ? { description: item.description } : {})
          };
        })
        .filter((item): item is ContentGalleryImage => Boolean(item));

      detail = {
        provider: 'curseforge',
        id: String(d.id),
        slug: d.slug,
        title: d.name,
        description: d.summary,
        body: htmlToReadableMarkdown(descRes.data ?? ''),
        kind,
        downloads: d.downloadCount,
        ...(d.dateCreated ? { published: d.dateCreated } : {}),
        ...(d.dateModified ? { updated: d.dateModified } : {}),
        website,
        ...(authors[0] ? { author: authors[0] } : {}),
        authors,
        ...(iconUrl ? { iconUrl } : {}),
        categories: [...new Set((d.categories ?? []).map((c) => c.name).filter(Boolean))],
        gameVersions,
        loaders,
        links: {
          website,
          ...(safeHttpsUrl(d.links?.sourceUrl) ? { source: safeHttpsUrl(d.links?.sourceUrl) } : {}),
          ...(safeHttpsUrl(d.links?.issuesUrl) ? { issues: safeHttpsUrl(d.links?.issuesUrl) } : {}),
          ...(safeHttpsUrl(d.links?.wikiUrl) ? { wiki: safeHttpsUrl(d.links?.wikiUrl) } : {})
        },
        gallery
      };
    }

    // Enrich with MC百科 Chinese title/link + MCIM Chinese description
    let catalog: McmodCatalog | undefined = this.mcmodCatalog;
    if (!catalog) {
      this.bundledFixturePromise ??= loadBundledMcmodFixtures().catch(() => ({ mods: [], modpacks: [], shaders: [], resourcepacks: [] }));
      catalog = await this.bundledFixturePromise;
    }
    await this.populateMcimTranslations([detail], signal);
    const enriched = this.enrichProjectWithMcmod(detail, catalog);
    detail = {
      ...detail,
      ...(enriched.chineseTitle ? { chineseTitle: enriched.chineseTitle } : {}),
      ...(enriched.chineseDescription ? { chineseDescription: enriched.chineseDescription } : {}),
      ...(enriched.mcmodUrl ? { mcmodUrl: enriched.mcmodUrl } : {})
    };

    if (this.detailCache.size > 60) {
      const oldest = this.detailCache.keys().next().value;
      if (oldest) this.detailCache.delete(oldest);
    }
    this.detailCache.set(cacheKey, { detail: structuredClone(detail), at: Date.now() });
    return detail;
  }

  async versions(input: ContentVersionsRequest, signal?: AbortSignal): Promise<ContentVersion[]> {
    const request = contentVersionsSchema.parse(input);
    const filterByModLoader = !request.kind || request.kind === 'mod';
    if (request.provider === 'modrinth') {
      const query = new URLSearchParams();
      if (request.minecraftVersion) query.set('game_versions', JSON.stringify([request.minecraftVersion]));
      if (request.loader && request.loader !== 'vanilla' && filterByModLoader) query.set('loaders', JSON.stringify([request.loader]));
      return (await this.json('modrinth', `/v2/project/${encodeURIComponent(request.projectId)}/version?${query}`, signal,
        (raw) => z.array(modrinthVersionSchema).max(5000).parse(raw))).map(modrinthVersion);
    }
    const projectId = curseId(request.projectId);
    const query = new URLSearchParams({ pageSize: '50' });
    if (request.minecraftVersion) query.set('gameVersion', request.minecraftVersion);
    if (request.loader && request.loader !== 'vanilla' && filterByModLoader) query.set('modLoaderType', String({ forge: 1, fabric: 4, quilt: 5, neoforge: 6 }[request.loader]));
    const raw = await this.json('curseforge', `/v1/mods/${projectId}/files?${query}`, signal,
      (value) => z.object({ data: z.array(curseFileSchema).max(100) }).parse(value));
    return raw.data.map(curseVersion);
  }

  async version(provider: ContentProvider, projectId: string, versionId: string, signal?: AbortSignal): Promise<ContentVersion> {
    if (provider === 'modrinth') {
      const version = modrinthVersion(await this.json('modrinth', `/v2/version/${encodeURIComponent(versionId)}`, signal,
        (raw) => modrinthVersionSchema.parse(raw)));
      if (projectId && version.projectId !== projectId) throw new ContentError('content_version_mismatch', '所选版本不属于当前项目，请重新选择。');
      return version;
    }
    const project = curseId(projectId); const fileId = curseId(versionId);
    const raw = await this.json('curseforge', `/v1/mods/${project}/files/${fileId}`, signal,
      (value) => z.object({ data: curseFileSchema }).parse(value));
    const version = curseVersion(raw.data);
    if (version.projectId !== projectId) throw new ContentError('content_version_mismatch', '文件项目身份不一致。');
    if (!version.files[0]!.url) {
      try {
        const link = await this.json('curseforge', `/v1/mods/${project}/files/${fileId}/download-url`, signal,
          (value) => z.object({ data: z.string().nullable() }).parse(value));
        if (link.data) version.files[0]!.url = link.data;
      } catch (error) {
        if (isAbortError(error)) throw error;
        // Leave download url unset so guided manual download can proceed instead of aborting.
      }
    }
    return version;
  }

  /**
   * Modrinth-only bulk lookup: maps file SHA-512 hashes to the exact published
   * version each file belongs to. This is how locally installed mods that did
   * not come through this launcher can still be identified reliably.
   */
  async versionsByHashes(hashes: string[], signal?: AbortSignal): Promise<Map<string, ContentVersion>> {
    const result = new Map<string, ContentVersion>();
    const unique = [...new Set(hashes.map(hash => hash.toLowerCase()).filter(hash => /^[a-f\d]{128}$/.test(hash)))];
    for (let index = 0; index < unique.length; index += 100) {
      const chunk = unique.slice(index, index + 100);
      const record = await this.jsonPost('modrinth', '/v2/version_files', { hashes: chunk, algorithm: 'sha512' }, signal,
        (raw) => z.record(z.string(), modrinthVersionSchema).parse(raw));
      for (const [hash, version] of Object.entries(record)) result.set(hash.toLowerCase(), modrinthVersion(version));
    }
    return result;
  }

  /** Modrinth-only bulk project lookup, used to label identified local files. */
  async projectsByIds(projectIds: string[], signal?: AbortSignal): Promise<Map<string, { title: string; slug: string }>> {
    const result = new Map<string, { title: string; slug: string }>();
    const unique = [...new Set(projectIds.filter(Boolean))];
    for (let index = 0; index < unique.length; index += 100) {
      const chunk = unique.slice(index, index + 100);
      const query = new URLSearchParams({ ids: JSON.stringify(chunk) });
      const projects = await this.json('modrinth', `/v2/projects?${query}`, signal,
        (raw) => z.array(z.object({ id: z.string(), title: z.string(), slug: z.string() })).max(200).parse(raw));
      for (const project of projects) result.set(project.id, { title: project.title, slug: project.slug });
    }
    return result;
  }

  private async json<T>(provider: ContentProvider, apiPath: string, signal: AbortSignal | undefined, parse: (raw: unknown) => T): Promise<T> {
    return this.requestJson(provider, apiPath, undefined, signal, parse);
  }

  private async jsonPost<T>(provider: ContentProvider, apiPath: string, body: unknown, signal: AbortSignal | undefined, parse: (raw: unknown) => T): Promise<T> {
    return this.requestJson(provider, apiPath, body, signal, parse);
  }

  private async requestJson<T>(
    provider: ContentProvider,
    apiPath: string,
    body: unknown | undefined,
    signal: AbortSignal | undefined,
    parse: (raw: unknown) => T
  ): Promise<T> {
    let lastError: unknown;
    // Mirror first — never touch CurseForge key storage on the success path.
    try {
      const url = contentApiUrl(provider, 'mirror', apiPath);
      const raw = body === undefined
        ? await fetchContentJson(this.fetcher, url, {}, signal)
        : await fetchContentJsonPost(this.fetcher, url, body, {}, signal);
      return parse(raw);
    } catch (error) {
      if (isAbortError(error)) throw error;
      lastError = error;
      if (error instanceof ContentError && (
        error.code === 'content_url_invalid'
        || error.code === 'content_url_untrusted'
        || error.code === 'content_id_invalid'
      )) throw error;
    }

    // Official fallback only after mirror failure.
    if (provider === 'curseforge') {
      let key: string | undefined;
      try {
        key = await this.options.readCurseForgeKey?.();
      } catch (error) {
        // Preserve secure-storage / key-read failures for the fallback path only.
        throw error;
      }
      if (!key) {
        if (lastError instanceof ContentError && lastError.code === 'content_provider_denied') throw lastError;
        throw new ContentError('curseforge_mirror_unavailable', OFFICIAL_KEY_REQUIRED_AFTER_MIRROR);
      }
      try {
        const url = contentApiUrl(provider, 'official', apiPath);
        const raw = body === undefined
          ? await fetchContentJson(this.fetcher, url, { 'x-api-key': key }, signal)
          : await fetchContentJsonPost(this.fetcher, url, body, { 'x-api-key': key }, signal);
        return parse(raw);
      } catch (error) {
        if (isAbortError(error)) throw error;
        lastError = error;
        if (error instanceof ContentError && (
          error.code === 'content_url_invalid'
          || error.code === 'content_url_untrusted'
          || error.code === 'content_id_invalid'
        )) throw error;
      }
    } else {
      try {
        const url = contentApiUrl(provider, 'official', apiPath);
        const raw = body === undefined
          ? await fetchContentJson(this.fetcher, url, {}, signal)
          : await fetchContentJsonPost(this.fetcher, url, body, {}, signal);
        return parse(raw);
      } catch (error) {
        if (isAbortError(error)) throw error;
        lastError = error;
        if (error instanceof ContentError && (
          error.code === 'content_url_invalid'
          || error.code === 'content_url_untrusted'
          || error.code === 'content_id_invalid'
        )) throw error;
      }
    }

    if (lastError instanceof ContentError && lastError.code === 'content_provider_denied') {
      throw lastError;
    }
    if (lastError instanceof ContentError) {
      if (lastError.code === 'content_provider_unavailable' || lastError.code === 'content_rate_limited') {
        throw new ContentError(lastError.code, MIRROR_AND_OFFICIAL_UNAVAILABLE);
      }
      throw lastError;
    }
    throw new ContentError('content_provider_unavailable', MIRROR_AND_OFFICIAL_UNAVAILABLE);
  }
}

function modrinthVersion(value: z.infer<typeof modrinthVersionSchema>): ContentVersion {
  return { provider: 'modrinth', id: value.id, projectId: value.project_id, name: value.name, version: value.version_number,
    published: value.date_published, ...(value.version_type ? { releaseChannel: value.version_type } : {}), minecraftVersions: value.game_versions, loaders: value.loaders,
    files: value.files.map(file => ({ name: safeFileName(file.filename), url: file.url, size: file.size, hashes: file.hashes, primary: file.primary })),
    dependencies: value.dependencies.map(item => ({ projectId: item.project_id ?? undefined, versionId: item.version_id ?? undefined, type: item.dependency_type })) };
}
function curseVersion(value: z.infer<typeof curseFileSchema>): ContentVersion {
  const file: ContentFile = { name: safeFileName(value.fileName), url: value.downloadUrl ?? undefined, size: value.fileLength,
    primary: true, hashes: Object.fromEntries(value.hashes.filter(hash => hash.algo === 1 || hash.algo === 2)
      .map(hash => [hash.algo === 1 ? 'sha1' : 'md5', hash.value])) };
  const loaders = value.gameVersions.map(item => item.toLowerCase()).filter(item => ['forge', 'fabric', 'neoforge', 'quilt'].includes(item));
  return { provider: 'curseforge', id: String(value.id), projectId: String(value.modId), name: value.displayName, version: value.displayName,
    published: value.fileDate, minecraftVersions: value.gameVersions.filter(item => /^\d+\.\d+/.test(item)), loaders, files: [file],
    dependencies: value.dependencies.filter(item => [2, 3, 5, 6].includes(item.relationType)).map(item => ({ projectId: String(item.modId),
      type: ({ 2: 'optional', 3: 'required', 5: 'incompatible', 6: 'embedded' } as const)[item.relationType as 2] })) };
}
function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'AbortError') return true;
  return error instanceof Error && error.name === 'AbortError';
}
function curseId(value: string): string { if (!/^[1-9]\d{0,14}$/.test(value)) throw new ContentError('content_id_invalid', '资源标识无效。'); return value; }
function safeFileName(value: string): string { const name = safeRelativeContentPath(value); if (name.includes('/')) throw new ContentError('content_filename_invalid', '资源文件名无效。'); return name; }

const TRUSTED_IMAGE_HOSTS = new Set([
  'cdn.modrinth.com',
  'media.forgecdn.net',
  'mediafilez.forgecdn.net',
  'mod.mcimirror.top',
  'mcimirror.top'
]);

function safeImageUrl(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== 'https:') return undefined;
    if (!TRUSTED_IMAGE_HOSTS.has(parsed.hostname.toLowerCase())) return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function safeHttpsUrl(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== 'https:') return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function normalizeSideSupport(value: string | undefined): ContentSideSupport | undefined {
  if (value === 'required' || value === 'optional' || value === 'unsupported' || value === 'unknown') return value;
  return undefined;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

function htmlToReadableMarkdown(html: string): string {
  if (!html || !html.trim()) return '';
  let text = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, '\n\n# $1\n\n')
    .replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, '\n\n## $1\n\n')
    .replace(/<h[3-6][^>]*>([\s\S]*?)<\/h[3-6]>/gi, '\n\n### $1\n\n')
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, '\n- $1')
    .replace(/<a[^>]+href=["'](https:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, label) => {
      const cleanLabel = label.replace(/<[^>]+>/g, '').trim();
      return cleanLabel ? `[${cleanLabel}](${href})` : href;
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|ul|ol|blockquote|pre|tr)>/gi, '\n\n')
    .replace(/<[^>]+>/g, '');
  text = decodeHtmlEntities(text)
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text.slice(0, 24000);
}