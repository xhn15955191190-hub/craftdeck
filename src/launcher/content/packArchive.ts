import fs from 'node:fs/promises';
import path from 'node:path';
import { ZipReader, type FileEntry } from '@zip.js/zip.js/index-native.js';
import { z } from 'zod';
import { NodeRandomAccessReader } from '../../localization/nodeRandomAccessReader.js';
import { readBoundedArchiveEntry } from '../../localization/boundedArchiveEntryReader.js';
import type { ContentFile, PackInspection } from '../../desktop/launcherContentSchemas.js';
import { ContentError, safeHmclFileApi, safeRelativeContentPath } from './contentHttp.js';

const MAX_ENTRIES = 100000;
const MAX_EXPANDED = 24 * 1024 ** 3;

const mrpackSchema = z.object({
  formatVersion: z.literal(1), game: z.literal('minecraft'), name: z.string().min(1).max(200), versionId: z.string().max(200),
  dependencies: z.record(z.string(), z.string().max(100)),
  files: z.array(z.object({
    path: z.string(),
    hashes: z.object({ sha1: z.string().regex(/^[a-f\d]{40}$/i), sha512: z.string().regex(/^[a-f\d]{128}$/i) }),
    fileSize: z.number().int().positive(), downloads: z.array(z.string().url()).min(1).max(20),
    env: z.object({ client: z.enum(['required', 'optional', 'unsupported']).optional(), server: z.string().optional() }).optional()
  })).max(20000)
});

const cursePackSchema = z.object({
  manifestType: z.literal('minecraftModpack'), manifestVersion: z.literal(1), name: z.string().max(200), version: z.string().max(200),
  minecraft: z.object({ version: z.string().max(80), modLoaders: z.array(z.object({ id: z.string().max(150), primary: z.boolean().optional() })).max(10) }),
  files: z.array(z.object({ projectID: z.number().int().positive(), fileID: z.number().int().positive(), required: z.boolean().default(true) })).max(20000),
  overrides: z.string().max(300).default('overrides')
});

const mcbbsAddonSchema = z.object({ id: z.string().max(80), version: z.string().max(100) });
const mcbbsPackSchema = z.object({
  manifestType: z.string().max(80).optional(),
  manifestVersion: z.union([z.number(), z.string()]).optional(),
  name: z.string().max(200).default('MCBBS 整合包'),
  version: z.string().max(200).default(''),
  author: z.string().max(200).optional(),
  description: z.string().max(4000).optional(),
  addons: z.array(mcbbsAddonSchema).min(1).max(32),
  files: z.array(z.object({
    type: z.string().max(40).optional(),
    path: z.string().max(500).optional(),
    hash: z.string().max(128).optional(),
    force: z.boolean().optional(),
    projectID: z.number().int().positive().optional(),
    fileID: z.number().int().positive().optional(),
    required: z.boolean().optional()
  }).superRefine((value, ctx) => {
    const hasCurse = Number.isInteger(value.projectID) && Number.isInteger(value.fileID);
    const hasPath = typeof value.path === 'string' && value.path.trim().length > 0;
    if (!hasCurse && !hasPath) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'MCBBS 文件条目需要 CurseForge projectID/fileID，或提供可落地的 path。'
      });
    }
  })).max(20000).optional(),
  overrides: z.string().max(300).default('overrides')
});

const hmclModpackSchema = z.object({
  name: z.string().max(200).default('HMCL 整合包'),
  author: z.string().max(200).optional(),
  version: z.string().max(200).default(''),
  gameVersion: z.string().max(80).optional(),
  description: z.string().max(4000).optional()
});

const hmclServerManifestSchema = z.object({
  name: z.string().max(200).default('HMCL 整合包'),
  author: z.string().max(200).optional(),
  version: z.string().max(200).default(''),
  description: z.string().max(4000).optional(),
  fileApi: z.string().max(2000).optional(),
  addons: z.array(mcbbsAddonSchema).min(1).max(32),
  files: z.array(z.object({
    path: z.string().max(500),
    hash: z.string().max(128).optional(),
    size: z.number().int().nonnegative().optional()
  })).max(20000).default([])
});

const mmcPackSchema = z.object({
  formatVersion: z.number().optional(),
  components: z.array(z.object({
    uid: z.string().max(200),
    version: z.string().max(100).optional(),
    cachedName: z.string().max(200).optional(),
    cachedVersion: z.string().max(100).optional(),
    disabled: z.boolean().optional()
  })).min(1).max(64)
});

export type PackDownload = { path: string; file: ContentFile; fallbackUrls?: string[]; optional: boolean; trustedOrigins?: string[] };
export type OpenedPack = {
  inspection: PackInspection;
  downloads: PackDownload[];
  curseFiles: Array<{ projectId: string; fileId: string; optional: boolean }>;
  overrides: Array<{ path: string; entry: FileEntry }>;
  archive: ZipReader<NodeRandomAccessReader>;
  close: () => Promise<void>;
};

class PackReader extends NodeRandomAccessReader {
  override async readUint8Array(offset: number, length: number) {
    if (length > 24 * 1024 * 1024) throw new ContentError('pack_metadata_oversized', '整合包文件目录过大。');
    return super.readUint8Array(offset, length);
  }
}

const ROOT_MARKERS = [
  'modrinth.index.json',
  'mcbbs.packmeta',
  'mmc-pack.json',
  'modpack.json',
  'server-manifest.json',
  'manifest.json',
  'instance.cfg'
] as const;

function resolveArchivePrefix(entries: Map<string, FileEntry>): string {
  for (const marker of ROOT_MARKERS) {
    if (entries.has(marker)) return '';
  }
  const tops = new Set<string>();
  for (const key of entries.keys()) {
    const slash = key.indexOf('/');
    if (slash <= 0) return '';
    tops.add(key.slice(0, slash + 1));
    if (tops.size > 1) return '';
  }
  if (tops.size !== 1) return '';
  const prefix = [...tops][0]!;
  for (const marker of ROOT_MARKERS) {
    if (entries.has(prefix + marker)) return prefix;
  }
  return '';
}

function entryAt(entries: Map<string, FileEntry>, prefix: string, relative: string): FileEntry | undefined {
  return entries.get(prefix + relative.toLowerCase());
}

async function readJsonEntry(entry: FileEntry): Promise<unknown> {
  const text = (await readBoundedArchiveEntry(entry, { maxBytes: 8 * 1024 * 1024 })).text;
  try {
    return JSON.parse(text);
  } catch {
    throw new ContentError('pack_manifest_invalid', '整合包清单无法解析为 JSON，文件可能已损坏。');
  }
}


function stripMavenClassifier(version: string | undefined): string | undefined {
  if (!version) return version;
  // Maven coordinates may append ":classifier" (e.g. ":universal"); never keep it in loaderVersion.
  const cut = version.indexOf(':');
  return cut === -1 ? version : version.slice(0, cut);
}

function isKnownMultiMcLoaderUid(uid: string): boolean {
  const value = uid.trim().toLowerCase();
  return value === 'net.minecraftforge'
    || value === 'net.neoforged'
    || value === 'net.neoforged.neoforge'
    || value === 'net.fabricmc.fabric-loader'
    || value === 'net.fabricmc'
    || value === 'org.quiltmc.quilt-loader'
    || value === 'org.quiltmc';
}

function isKnownAddonLoaderId(id: string): boolean {
  const value = id.trim().toLowerCase();
  return value === 'forge'
    || value === 'fabric'
    || value === 'fabric-loader'
    || value === 'neoforge'
    || value === 'quilt'
    || value === 'quilt-loader';
}

function unsupportedPackLoaderError(name: string): ContentError {
  const label = name.trim() || '未知';
  return new ContentError('pack_loader_unsupported', `不支持该加载器：${label}`);
}

function looksLikeDeclaredLoaderId(id: string): boolean {
  const value = id.trim().toLowerCase();
  if (!value) return false;
  if (value === 'game' || value === 'minecraft') return false;
  return true;
}

function isMultiMcInfrastructureUid(uid: string): boolean {
  const value = uid.trim().toLowerCase();
  if (value === 'net.minecraft') return true;
  if (value.startsWith('org.lwjgl')) return true;
  if (value === 'net.minecraft.java' || value.endsWith('.java') || value.includes('java.runtime')) return true;
  // Mapping / intermediary components accompany loaders but are not loaders themselves.
  if (value === 'net.fabricmc.intermediary' || value === 'net.fabricmc.yarn' || value === 'org.quiltmc.hashed') return true;
  return false;
}

function detectUnsupportedLoaderMention(text: string): string | undefined {
  if (/liteloader|com\.mumfrey/i.test(text)) return 'LiteLoader';
  if (/\brift-loader\b|net\.dimdev\.rift|"id"\s*:\s*"rift-/i.test(text)) return 'Rift';
  if (/org\.spongepowered:mixin:|"id"\s*:\s*"liteloader-/i.test(text) && /liteloader/i.test(text)) return 'LiteLoader';
  return undefined;
}

function parseCurseOrMcbbsLoaderId(loaderId: string | undefined): { loader: PackInspection['loader']; loaderVersion?: string } {
  if (!loaderId) return { loader: 'vanilla' };
  if (loaderId.startsWith('forge-')) return { loader: 'forge', loaderVersion: stripMavenClassifier(loaderId.slice(6)) };
  if (loaderId.startsWith('fabric-')) return { loader: 'fabric', loaderVersion: stripMavenClassifier(loaderId.slice(7)) };
  if (loaderId.startsWith('neoforge-')) return { loader: 'neoforge', loaderVersion: stripMavenClassifier(loaderId.slice(9)) };
  if (loaderId.startsWith('quilt-')) return { loader: 'quilt', loaderVersion: stripMavenClassifier(loaderId.slice(6)) };
  if (/quilt/i.test(loaderId)) return { loader: 'quilt', loaderVersion: stripMavenClassifier(loaderId.replace(/^quilt-?/i, '') || undefined) };
  throw unsupportedPackLoaderError(loaderId);
}

function parseAddonLoader(addons: Array<{ id: string; version: string }>): {
  minecraftVersion: string;
  loader: PackInspection['loader'];
  loaderVersion?: string;
} {
  const game = addons.find(item => item.id === 'game' || item.id === 'minecraft');
  if (!game?.version) throw new ContentError('pack_game_missing', '整合包没有声明游戏版本。');
  const forge = addons.find(item => item.id === 'forge');
  const fabric = addons.find(item => item.id === 'fabric' || item.id === 'fabric-loader');
  const neoforge = addons.find(item => item.id === 'neoforge' || item.id === 'neoForge');
  const quilt = addons.find(item => item.id === 'quilt' || item.id === 'quilt-loader');
  const present = [forge, fabric, neoforge, quilt].filter(Boolean);
  if (present.length > 1) throw new ContentError('pack_loader_ambiguous', '整合包声明了多个加载器。');
  for (const item of addons) {
    if (item.id === 'game' || item.id === 'minecraft') continue;
    if (!isKnownAddonLoaderId(item.id)) throw unsupportedPackLoaderError(item.id);
  }
  if (forge) return { minecraftVersion: game.version, loader: 'forge', loaderVersion: stripMavenClassifier(forge.version) };
  if (neoforge) return { minecraftVersion: game.version, loader: 'neoforge', loaderVersion: stripMavenClassifier(neoforge.version) };
  if (fabric) return { minecraftVersion: game.version, loader: 'fabric', loaderVersion: stripMavenClassifier(fabric.version) };
  if (quilt) return { minecraftVersion: game.version, loader: 'quilt', loaderVersion: stripMavenClassifier(quilt.version) };
  return { minecraftVersion: game.version, loader: 'vanilla' };
}

function collectOverrideLayer(
  entries: Map<string, FileEntry>,
  prefix: string,
  layer: string
): Map<string, { path: string; entry: FileEntry }> {
  const overrides = new Map<string, { path: string; entry: FileEntry }>();
  const layerKey = layer.toLowerCase().replace(/\/+$/, '');
  if (!layerKey) return overrides;
  const root = prefix + layerKey + '/';
  for (const [key, entry] of entries) {
    if (!key.startsWith(root)) continue;
    const after = key.slice(root.length);
    if (!after) continue;
    try {
      // Strip exactly the already-matched leading prefix+layer root (not the first
      // substring occurrence of the layer name, which breaks nested minecraft/).
      const filename = entry.filename.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
      const lowerFilename = filename.toLowerCase();
      const relativeSource = lowerFilename.startsWith(root)
        ? filename.slice(root.length)
        : after;
      const relative = safePackGamePath(relativeSource);
      overrides.set(relative.toLowerCase(), { path: relative, entry });
    } catch (error) {
      if (error instanceof ContentError && error.code === 'pack_reserved_path') continue;
      throw error;
    }
  }
  return overrides;
}

function collectGameDirOverrides(
  entries: Map<string, FileEntry>,
  prefix: string,
  gameDirs: string[]
): Map<string, { path: string; entry: FileEntry }> {
  const overrides = new Map<string, { path: string; entry: FileEntry }>();
  for (const dir of gameDirs) {
    for (const [pathKey, value] of collectOverrideLayer(entries, prefix, dir)) {
      overrides.set(pathKey, value);
    }
  }
  return overrides;
}

function detectLoaderFromVersionJson(text: string): { loader: PackInspection['loader']; loaderVersion?: string } | undefined {
  const lower = text.toLowerCase();
  const quilt = text.match(/org\.quiltmc:quilt-loader:([0-9][^"\s]+)/i);
  if (quilt) return { loader: 'quilt', loaderVersion: stripMavenClassifier(quilt[1]) };
  const neo = text.match(/net\.neoforged:neoforge:([0-9][^"\s]+)/i)
    || text.match(/"id"\s*:\s*"neoforge-([^"]+)"/i);
  if (neo) return { loader: 'neoforge', loaderVersion: stripMavenClassifier(neo[1]) };
  // Modern Forge profiles declare fmlloader; legacy ones still use forge.
  const forge = text.match(/net\.minecraftforge:(?:forge|fmlloader):[0-9.]+-([0-9][^"\s]+)/i)
    || text.match(/"id"\s*:\s*"forge-([^"]+)"/i);
  if (forge) return { loader: 'forge', loaderVersion: stripMavenClassifier(forge[1]) };
  const fabric = text.match(/net\.fabricmc:fabric-loader:([0-9][^"\s]+)/i);
  if (fabric) return { loader: 'fabric', loaderVersion: stripMavenClassifier(fabric[1]) };
  const unsupported = detectUnsupportedLoaderMention(text);
  if (unsupported) throw unsupportedPackLoaderError(unsupported);
  return undefined;
}

async function inferHmclLoader(
  entries: Map<string, FileEntry>,
  prefix: string
): Promise<{ loader: PackInspection['loader']; loaderVersion?: string; warnings: string[] }> {
  const warnings: string[] = [];
  const candidates: FileEntry[] = [];
  // HMCL exports commonly store the runnable profile at minecraft/pack.json.
  for (const relative of ['minecraft/pack.json', '.minecraft/pack.json']) {
    const entry = entries.get((prefix + relative).toLowerCase());
    if (entry) candidates.push(entry);
  }
  for (const [key, entry] of entries) {
    if (!key.startsWith(prefix)) continue;
    const rest = key.slice(prefix.length);
    if (/^(?:minecraft|\.minecraft)\/versions\/[^/]+\/[^/]+\.json$/i.test(rest)) candidates.push(entry);
  }
  for (const entry of candidates.slice(0, 10)) {
    try {
      const text = (await readBoundedArchiveEntry(entry, { maxBytes: 4 * 1024 * 1024 })).text;
      const detected = detectLoaderFromVersionJson(text);
      if (detected) return { ...detected, warnings };
    } catch (error) {
      if (error instanceof ContentError && error.code === 'pack_loader_unsupported') throw error;
    }
  }
  warnings.push('未能从整合包版本文件识别加载器，将按原版安装；请确认包内 mods 与加载器匹配。');
  return { loader: 'vanilla', warnings };
}

function parseInstanceCfgName(text: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const match = /^name\s*=\s*(.+)$/i.exec(line.trim());
    if (match) return match[1]!.trim().slice(0, 200) || undefined;
  }
  return undefined;
}

function parseMmcComponents(components: z.infer<typeof mmcPackSchema>['components']): {
  minecraftVersion: string;
  loader: PackInspection['loader'];
  loaderVersion?: string;
} {
  const enabled = components.filter(item => !item.disabled);
  const mc = enabled.find(item => item.uid === 'net.minecraft');
  const minecraftVersion = mc?.version || mc?.cachedVersion;
  if (!minecraftVersion) throw new ContentError('pack_game_missing', '整合包没有声明游戏版本。');
  const forge = enabled.find(item => item.uid === 'net.minecraftforge');
  const neoforge = enabled.find(item => item.uid === 'net.neoforged' || item.uid === 'net.neoforged.neoforge');
  const fabric = enabled.find(item => item.uid === 'net.fabricmc.fabric-loader' || item.uid === 'net.fabricmc');
  const quilt = enabled.find(item => item.uid === 'org.quiltmc.quilt-loader' || item.uid === 'org.quiltmc');
  const loaders = [forge, neoforge, fabric, quilt].filter(Boolean);
  if (loaders.length > 1) throw new ContentError('pack_loader_ambiguous', '整合包声明了多个加载器。');
  for (const item of enabled) {
    if (isMultiMcInfrastructureUid(item.uid)) continue;
    if (!isKnownMultiMcLoaderUid(item.uid)) throw unsupportedPackLoaderError(item.cachedName || item.uid);
  }
  if (forge) return { minecraftVersion, loader: 'forge', loaderVersion: stripMavenClassifier(forge.version || forge.cachedVersion) };
  if (neoforge) return { minecraftVersion, loader: 'neoforge', loaderVersion: stripMavenClassifier(neoforge.version || neoforge.cachedVersion) };
  if (fabric) return { minecraftVersion, loader: 'fabric', loaderVersion: stripMavenClassifier(fabric.version || fabric.cachedVersion) };
  if (quilt) return { minecraftVersion, loader: 'quilt', loaderVersion: stripMavenClassifier(quilt.version || quilt.cachedVersion) };
  return { minecraftVersion, loader: 'vanilla' };
}

export async function openPackArchive(archivePath: string): Promise<OpenedPack> {
  if (!path.isAbsolute(archivePath) || !/\.(?:zip|mrpack)$/i.test(archivePath) || /^[\\/]{2}/.test(archivePath)) {
    throw new ContentError('pack_path_invalid', '请选择本机 ZIP 或 MRPACK 整合包文件。');
  }
  const stat = await fs.lstat(archivePath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8 * 1024 ** 3) {
    throw new ContentError('pack_archive_invalid', '整合包文件无效或超出限制。');
  }
  const reader = new PackReader(archivePath);
  try { await reader.init(); } catch (error) { await reader.close().catch(() => {}); throw error; }
  const archive = new ZipReader(reader, { useWebWorkers: false, checkSignature: true, checkOverlappingEntry: true });
  try {
    const entries = new Map<string, FileEntry>();
    let expanded = 0;
    let count = 0;
    for await (const entry of archive.getEntriesGenerator()) {
      if (++count > MAX_ENTRIES) throw new ContentError('pack_entries_excessive', '整合包文件数量超过限制。');
      if (entry.directory) continue;
      const normalized = safeRelativeContentPath(entry.filename.replace(/\\/g, '/').replace(/^(?:\.\/)+/, ''));
      const key = normalized.toLowerCase();
      if (entries.has(key)) throw new ContentError('pack_duplicate_file', '整合包包含重复或大小写冲突的文件。');
      if (entry.encrypted || !Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize > 2 * 1024 ** 3) {
        throw new ContentError('pack_entry_invalid', '整合包中存在无法安全读取的文件。');
      }
      expanded += entry.uncompressedSize;
      if (expanded > MAX_EXPANDED) throw new ContentError('pack_expansion_excessive', '整合包展开大小超过限制。');
      entries.set(key, entry as FileEntry);
    }

    const prefix = resolveArchivePrefix(entries);
    const mr = entryAt(entries, prefix, 'modrinth.index.json');
    const mcbbsMeta = entryAt(entries, prefix, 'mcbbs.packmeta');
    const mmc = entryAt(entries, prefix, 'mmc-pack.json');
    const hmclModpack = entryAt(entries, prefix, 'modpack.json');
    const hmclServer = entryAt(entries, prefix, 'server-manifest.json');
    const manifestJson = entryAt(entries, prefix, 'manifest.json');

    const primaryHits = [mr && 'modrinth', mcbbsMeta && 'mcbbs', mmc && 'multimc', hmclModpack && 'hmcl', hmclServer && 'hmcl-server'].filter(Boolean);
    if (primaryHits.length > 1) {
      throw new ContentError('pack_ambiguous_format', '整合包同时包含多个格式清单，请核对来源。');
    }
    if (mr && manifestJson) {
      throw new ContentError('pack_ambiguous_format', '整合包同时包含多个格式清单，请核对来源。');
    }

    let inspection: PackInspection;
    const downloads: PackDownload[] = [];
    const curseFiles: OpenedPack['curseFiles'] = [];
    let overrides = new Map<string, { path: string; entry: FileEntry }>();

    if (mr) {
      const manifest = mrpackSchema.parse(await readJsonEntry(mr));
      const loader = parseDependencies(manifest.dependencies);
      inspection = {
        format: 'modrinth', name: manifest.name, version: manifest.versionId, minecraftVersion: loader.minecraftVersion,
        loader: loader.loader, loaderVersion: loader.loaderVersion, files: manifest.files.length, optionalFiles: [], warnings: []
      };
      const paths = new Set<string>();
      for (const item of manifest.files) {
        const relative = safePackGamePath(item.path);
        if (paths.has(relative.toLowerCase())) throw new ContentError('pack_duplicate_file', '整合包下载清单包含重复目标。');
        paths.add(relative.toLowerCase());
        if (item.env?.client === 'unsupported') continue;
        const optional = item.env?.client === 'optional';
        if (optional) inspection.optionalFiles.push(relative);
        downloads.push({
          path: relative, optional, fallbackUrls: item.downloads.slice(1),
          file: { name: path.posix.basename(relative), size: item.fileSize, hashes: item.hashes, url: item.downloads[0], primary: true }
        });
      }
      for (const key of Object.keys(manifest.dependencies)) {
        if (!['minecraft', 'forge', 'fabric-loader', 'neoforge', 'quilt-loader'].includes(key)) {
          throw new ContentError('pack_dependency_unsupported', '整合包声明了尚未支持的安装组件：' + key);
        }
      }
      overrides = collectGameDirOverrides(entries, prefix, ['overrides', 'client-overrides']);
    } else if (mcbbsMeta || (manifestJson && !mmc && !hmclModpack && !hmclServer)) {
      const raw = await readJsonEntry(mcbbsMeta ?? manifestJson!);
      const asRecord = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
      const isMcbbs = Boolean(mcbbsMeta) || Array.isArray(asRecord.addons);
      if (!isMcbbs) {
        const manifest = cursePackSchema.parse(raw);
        if (manifest.minecraft.modLoaders.length > 1) {
          throw new ContentError('pack_loader_ambiguous', '整合包同时声明多个加载器，暂时无法自动安装。');
        }
        const parsed = parseCurseOrMcbbsLoaderId(manifest.minecraft.modLoaders[0]?.id);
        const overrideRoot = normalizeOverrideRoot(manifest.overrides);
        inspection = {
          format: 'curseforge', name: manifest.name, version: manifest.version, minecraftVersion: manifest.minecraft.version,
          loader: parsed.loader, loaderVersion: parsed.loaderVersion, files: manifest.files.length, optionalFiles: [], warnings: []
        };
        for (const item of manifest.files) {
          const file = { projectId: String(item.projectID), fileId: String(item.fileID), optional: !item.required };
          curseFiles.push(file);
          if (file.optional) inspection.optionalFiles.push(file.projectId + '/' + file.fileId);
        }
        overrides = collectOverrideLayer(entries, prefix, overrideRoot);
      } else {
        const manifest = mcbbsPackSchema.parse(raw);
        const loader = parseAddonLoader(manifest.addons);
        inspection = {
          format: 'mcbbs', name: manifest.name, version: manifest.version, minecraftVersion: loader.minecraftVersion,
          loader: loader.loader, loaderVersion: loader.loaderVersion, files: manifest.files?.length ?? 0,
          optionalFiles: [], warnings: []
        };
        const overrideRoot = normalizeOverrideRoot(manifest.overrides);
        overrides = collectOverrideLayer(entries, prefix, overrideRoot);
        for (const item of manifest.files ?? []) {
          const hasCurse = Number.isInteger(item.projectID) && Number.isInteger(item.fileID);
          if (hasCurse) {
            const file = { projectId: String(item.projectID), fileId: String(item.fileID), optional: item.required === false };
            curseFiles.push(file);
            if (file.optional) inspection.optionalFiles.push(file.projectId + '/' + file.fileId);
            continue;
          }
          const addonPath = typeof item.path === 'string' ? item.path.trim() : '';
          if (!addonPath) {
            throw new ContentError('pack_manifest_invalid', 'MCBBS 文件清单包含无法识别的条目（缺少 CurseForge ID 与 path）。');
          }
          let relative: string;
          try {
            relative = safePackGamePath(addonPath);
          } catch (error) {
            if (error instanceof ContentError && error.code === 'pack_reserved_path') continue;
            throw error;
          }
          if (overrides.has(relative.toLowerCase())) continue;
          const candidates = [
            (prefix + overrideRoot + '/' + relative).toLowerCase(),
            (prefix + relative).toLowerCase()
          ];
          const embedded = candidates.map((key) => entries.get(key)).find(Boolean);
          if (!embedded) {
            throw new ContentError(
              'pack_mcbbs_addon_unresolved',
              'MCBBS 整合包的本地附件未包含在压缩包中，且没有 CurseForge 编号可供下载：' + relative
            );
          }
          overrides.set(relative.toLowerCase(), { path: relative, entry: embedded });
        }
        inspection.files = manifest.files?.length ?? overrides.size;
      }
    } else if (mmc) {
      const pack = mmcPackSchema.parse(await readJsonEntry(mmc));
      const loader = parseMmcComponents(pack.components);
      const cfgEntry = entryAt(entries, prefix, 'instance.cfg');
      let name = 'MultiMC 实例';
      if (cfgEntry) {
        try {
          const cfgText = (await readBoundedArchiveEntry(cfgEntry, { maxBytes: 256 * 1024 })).text;
          name = parseInstanceCfgName(cfgText) || name;
        } catch { /* keep default */ }
      } else if (prefix) {
        name = prefix.replace(/\/$/, '').slice(0, 200) || name;
      }
      inspection = {
        format: 'multimc', name, version: loader.loaderVersion || loader.minecraftVersion,
        minecraftVersion: loader.minecraftVersion, loader: loader.loader, loaderVersion: loader.loaderVersion,
        files: 0, optionalFiles: [], warnings: cfgEntry ? [] : ['未找到 instance.cfg，已仅根据 mmc-pack.json 识别。']
      };
      overrides = collectGameDirOverrides(entries, prefix, ['minecraft', '.minecraft']);
      inspection.files = overrides.size;
    } else if (hmclModpack) {
      const manifest = hmclModpackSchema.parse(await readJsonEntry(hmclModpack));
      if (!manifest.gameVersion) throw new ContentError('pack_game_missing', '整合包没有声明游戏版本。');
      const inferred = await inferHmclLoader(entries, prefix);
      inspection = {
        format: 'hmcl', name: manifest.name, version: manifest.version, minecraftVersion: manifest.gameVersion,
        loader: inferred.loader, loaderVersion: inferred.loaderVersion, files: 0, optionalFiles: [], warnings: inferred.warnings
      };
      overrides = collectGameDirOverrides(entries, prefix, ['minecraft', '.minecraft']);
      inspection.files = overrides.size;
    } else if (hmclServer) {
      const manifest = hmclServerManifestSchema.parse(await readJsonEntry(hmclServer));
      const loader = parseAddonLoader(manifest.addons);
      inspection = {
        format: 'hmcl', name: manifest.name, version: manifest.version, minecraftVersion: loader.minecraftVersion,
        loader: loader.loader, loaderVersion: loader.loaderVersion, files: manifest.files.length, optionalFiles: [], warnings: []
      };
      const localOverrides = new Map<string, { path: string; entry: FileEntry }>();
      let fileApi: URL | undefined;
      let trustedOrigins: string[] | undefined;
      if (manifest.fileApi?.trim()) {
        fileApi = safeHmclFileApi(manifest.fileApi.trim());
        trustedOrigins = [fileApi.origin];
      }
      let unresolved = 0;
      for (const item of manifest.files) {
        let relative: string;
        try {
          relative = safePackGamePath(item.path);
        } catch (error) {
          if (error instanceof ContentError && error.code === 'pack_reserved_path') continue;
          throw error;
        }
        const relativeKey = prefix + safeRelativeContentPath(item.path).toLowerCase();
        const entry = entries.get(relativeKey) ?? entries.get((prefix + 'overrides/' + safeRelativeContentPath(item.path)).toLowerCase());
        if (entry) {
          localOverrides.set(relative.toLowerCase(), { path: relative, entry });
          continue;
        }
        const sha1 = typeof item.hash === 'string' ? item.hash.trim().toLowerCase() : '';
        const size = item.size;
        if (!fileApi) {
          unresolved += 1;
          continue;
        }
        if (!/^[a-f\d]{40}$/.test(sha1)) {
          throw new ContentError('pack_file_api_hash_missing', 'HMCL 整合包远程文件缺少可校验的 SHA-1，已停止导入。');
        }
        // HMCL sometimes emits size:0 to mean "unknown"; treat it like an omitted size
        // instead of a hard mismatch / invalid-size failure.
        const hasSize = Number.isSafeInteger(size) && (size as number) >= 1;
        if (size !== undefined && size !== 0 && !hasSize) {
          throw new ContentError('pack_file_api_size_missing', 'HMCL 整合包远程文件大小无效，已停止导入。');
        }
        const base = fileApi.href.replace(/\/$/, '');
        const encodedPath = safeRelativeContentPath(item.path).split('/').map(encodeURIComponent).join('/');
        downloads.push({
          path: relative,
          optional: false,
          trustedOrigins,
          file: {
            name: path.posix.basename(relative),
            ...(hasSize ? { size: size as number } : {}),
            hashes: { sha1 },
            url: base + '/overrides/' + encodedPath,
            primary: true
          }
        });
      }
      if (unresolved) {
        if (!fileApi) {
          throw new ContentError(
            'pack_file_api_missing',
            '该 HMCL 服务器整合包需要在线文件源（fileApi），当前无法下载清单中的远程文件。'
          );
        }
        throw new ContentError('pack_file_api_unreachable', 'HMCL 整合包在线文件源无法解析部分远程文件，请检查 fileApi 与清单后重试。');
      }
      if (!localOverrides.size && !downloads.length && manifest.files.length) {
        throw new ContentError(
          'pack_file_api_missing',
          '该 HMCL 服务器整合包需要在线文件源（fileApi），当前无法下载清单中的远程文件。'
        );
      }
      for (const [key, value] of collectGameDirOverrides(entries, prefix, ['minecraft', '.minecraft', 'overrides'])) {
        localOverrides.set(key, value);
      }
      overrides = localOverrides;
      inspection.files = overrides.size + downloads.length;
    } else {
      throw new ContentError('pack_format_unsupported', '未识别的整合包格式。支持 Modrinth、CurseForge、MCBBS、HMCL、MultiMC/Prism 导出包。');
    }

    return {
      inspection, downloads, curseFiles, overrides: [...overrides.values()], archive,
      close: async () => { try { await archive.close(); } finally { await reader.close(); } }
    };
  } catch (error) {
    try { await archive.close(); } finally { await reader.close(); }
    throw error instanceof ContentError ? error : new ContentError('pack_manifest_invalid', '整合包清单或归档格式无效。');
  }
}

export async function inspectPackArchive(archivePath: string): Promise<PackInspection> {
  const opened = await openPackArchive(archivePath);
  try { return opened.inspection; } finally { await opened.close(); }
}

function normalizeOverrideRoot(raw: string): string {
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  return cleaned ? safeRelativeContentPath(cleaned) : '';
}

export function safePackGamePath(value: string): string {
  const relative = safeRelativeContentPath(value);
  const first = relative.split('/')[0]!.toLowerCase();
  if (first.startsWith('.companion')
    || ['versions', 'libraries', 'assets', 'pcl', 'launcher_accounts.json', 'launcher_profiles.json', 'accounts.json', 'session.json'].includes(first)
    || /\.(?:exe|dll|bat|cmd|ps1|vbs|lnk|url|com|msi)$/i.test(relative)
    || !relative.includes('/') && /\.(?:jar|json)$/i.test(relative)) {
    throw new ContentError('pack_reserved_path', '整合包包含不能覆盖的启动器或可执行文件。');
  }
  return relative;
}

function parseDependencies(dependencies: Record<string, string>) {
  const minecraftVersion = dependencies.minecraft;
  if (!minecraftVersion) throw new ContentError('pack_game_missing', '整合包没有声明游戏版本。');
  const supportedKeys = ['forge', 'fabric-loader', 'neoforge', 'quilt-loader'] as const;
  const loaders = supportedKeys.filter(key => dependencies[key]);
  if (loaders.length > 1) throw new ContentError('pack_loader_ambiguous', '整合包声明了多个加载器。');
  const loaderKey = loaders[0];
  if (!loaderKey) {
    const unknown = Object.keys(dependencies).find((key) => key !== 'minecraft');
    if (unknown) throw unsupportedPackLoaderError(unknown);
  }
  const loader: PackInspection['loader'] = loaderKey === 'forge' ? 'forge'
    : loaderKey === 'neoforge' ? 'neoforge'
    : loaderKey === 'quilt-loader' ? 'quilt'
    : loaderKey ? 'fabric'
    : 'vanilla';
  return { minecraftVersion, loader, loaderVersion: loaderKey ? dependencies[loaderKey] : undefined };
}
