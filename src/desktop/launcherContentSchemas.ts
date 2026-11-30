import { z } from 'zod';

export const LAUNCHER_CONTENT_IPC = {
  settings: 'launcher:content:settings', configure: 'launcher:content:configure', search: 'launcher:content:search',
  versions: 'launcher:content:versions', plan: 'launcher:content:plan', install: 'launcher:content:install',
  installed: 'launcher:content:installed', updates: 'launcher:content:updates', remove: 'launcher:content:remove',
  importPack: 'launcher:content:pack:import', inspectPack: 'launcher:content:pack:inspect',
  status: 'launcher:content:status', cancel: 'launcher:content:cancel'
} as const;
export const contentProviderSchema = z.enum(['modrinth', 'curseforge']);
export const contentSearchProviderSchema = z.enum(['modrinth', 'curseforge', 'all']);
export const contentKindSchema = z.enum(['mod', 'modpack', 'resourcepack', 'shader', 'datapack']);
export const contentSearchSchema = z.object({
  provider: contentSearchProviderSchema, kind: contentKindSchema, query: z.string().max(200).default(''),
  minecraftVersion: z.string().max(80).optional(), loader: z.enum(['forge', 'fabric', 'quilt', 'vanilla', 'neoforge']).optional(),
  sortBy: z.enum(['downloads', 'updated', 'newest']).optional(),
  category: z.string().max(60).optional(),
  offset: z.number().int().min(0).max(10000).default(0),
  /** Merged-search per-source cursors (provider=all). Ignored for single-source search. */
  modrinthOffset: z.number().int().min(0).max(10000).optional(),
  curseforgeOffset: z.number().int().min(0).max(10000).optional(),
  /** Identity keys already shown on earlier merged pages (slug or title|author). */
  excludeKeys: z.array(z.string().max(200)).max(2000).optional() // UI keeps a large session window
}).strict();
export const contentVersionsSchema = z.object({
  provider: contentProviderSchema, projectId: z.string().min(1).max(160), kind: contentKindSchema.optional(),
  minecraftVersion: z.string().max(80).optional(), loader: z.enum(['forge', 'fabric', 'quilt', 'vanilla', 'neoforge']).optional()
}).strict();
export const contentProjectDetailSchema = z.object({
  provider: contentProviderSchema,
  projectId: z.string().min(1).max(160),
  kind: contentKindSchema.optional()
}).strict();
export const contentTranslateSchema = z.object({
  summary: z.string().max(4000).optional(),
  body: z.string().max(32000).optional(),
  captions: z.array(z.string().max(800)).max(60).optional()
}).strict();
export type ContentProvider = z.infer<typeof contentProviderSchema>;
export type ContentSearchProvider = z.infer<typeof contentSearchProviderSchema>;
export type ContentKind = z.infer<typeof contentKindSchema>;
export type ContentSearchRequest = z.input<typeof contentSearchSchema>;
export type ContentVersionsRequest = z.infer<typeof contentVersionsSchema>;
export type ContentProjectDetailRequest = z.infer<typeof contentProjectDetailSchema>;
export type ContentTranslateRequest = z.infer<typeof contentTranslateSchema>;
export type ContentTranslateResult = {
  summary?: string;
  body?: string;
  captions?: string[];
  translated: boolean;
};
export type ContentProject = { provider: ContentProvider; id: string; slug: string; title: string; description: string; kind: ContentKind; downloads: number; website: string; author?: string; iconUrl?: string; chineseTitle?: string; chineseDescription?: string; mcmodUrl?: string };
export type ContentGalleryImage = { url: string; thumbnailUrl?: string; title?: string; description?: string; featured?: boolean };
export type ContentSideSupport = 'required' | 'optional' | 'unsupported' | 'unknown';
export type ContentProjectDetail = ContentProject & {
  body: string;
  authors: string[];
  categories: string[];
  gameVersions: string[];
  loaders: string[];
  published?: string;
  updated?: string;
  followers?: number;
  clientSide?: ContentSideSupport;
  serverSide?: ContentSideSupport;
  license?: string;
  links: {
    website: string;
    source?: string;
    issues?: string;
    wiki?: string;
    discord?: string;
  };
  gallery: ContentGalleryImage[];
};
export type ContentSearchSourceError = { provider: ContentProvider; message: string };
export type ContentSearchResult = {
  projects: ContentProject[]; offset: number; total: number; limit: number; sourceErrors?: ContentSearchSourceError[];
  /** Next Modrinth API offset after this merged page (provider=all). */
  modrinthOffset?: number;
  /** Next CurseForge API offset after this merged page (provider=all). */
  curseforgeOffset?: number;
  modrinthExhausted?: boolean;
  curseforgeExhausted?: boolean;
  /** Keys emitted on this page; client unions into excludeKeys for the next request. */
  emittedKeys?: string[];
};
export type ContentFile = { name: string; url?: string; hashes: { sha1?: string; sha512?: string; md5?: string }; size?: number; primary: boolean };
export type ContentManualFile = { fileName: string; localPath: string };
export type ContentManualDownload = {
  fileName: string; relativePath: string; versionId: string; projectId: string; versionName: string;
  website: string; hashes: ContentFile['hashes']; size?: number;
};
export type ContentDependency = { projectId?: string; versionId?: string; type: 'required' | 'optional' | 'incompatible' | 'embedded' };
export type ContentVersion = { provider: ContentProvider; id: string; projectId: string; name: string; version: string; published: string; releaseChannel?: 'release' | 'beta' | 'alpha'; minecraftVersions: string[]; loaders: string[]; files: ContentFile[]; dependencies: ContentDependency[] };
export type ContentInstallRequest = { gameDir: string; provider: ContentProvider; projectId: string; versionId: string; minecraftVersion: string; loader: 'forge' | 'fabric' | 'quilt' | 'vanilla' | 'neoforge'; kind: Exclude<ContentKind, 'modpack'>; worldName?: string; adoptFileName?: string; adoptVersionId?: string; downloadPageUrl?: string; manualFiles?: ContentManualFile[] };
export type ContentInstallPlan = { request: ContentInstallRequest; versions: ContentVersion[]; files: Array<{ version: ContentVersion; file: ContentFile; relativePath: string }>; warnings: string[]; blocked: string[]; manualDownloads: ContentManualDownload[] };
export type InstalledContent = { provider: ContentProvider; projectId: string; versionId: string; kind: Exclude<ContentKind, 'modpack'>; name: string; version: string; files: Array<{ path: string; sha256: string }>; installedAt: string; minecraftVersion: string; loader: string; dependencies?: ContentDependency[]; worldName?: string };
export type ContentTaskSnapshot = { runId?: string; status: 'idle' | 'running' | 'canceling' | 'canceled' | 'failed' | 'ready'; operation?: 'install' | 'pack'; message: string; completed: number; total: number; downloadedBytes: number; errorCode?: string; gameDir?: string; manualDownloads?: ContentManualDownload[] };
export type PackInspection = { format: 'modrinth' | 'curseforge' | 'mcbbs' | 'hmcl' | 'multimc'; name: string; version: string; minecraftVersion: string; loader: 'vanilla' | 'forge' | 'fabric' | 'quilt' | 'neoforge'; loaderVersion?: string; files: number; optionalFiles: string[]; warnings: string[] };
export type PackImportRequest = { archivePath: string; minecraftRoot: string; instanceId: string; javaPath?: string; includeOptional?: boolean; manualFiles?: ContentManualFile[] };
