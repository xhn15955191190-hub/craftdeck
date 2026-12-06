import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { Uint8ArrayReader, ZipWriter } from '@zip.js/zip.js/index-native.js';
import type { ContentVersion } from '../desktop/launcherContentSchemas.js';
import { safePackGamePath } from './content/packArchive.js';
import { getInstanceGameDirectory } from './instanceManager.js';
import { parseInstalledVersion } from './versionParser.js';

export type MrpackExportResult = {
  outputPath: string;
  name: string;
  minecraftVersion: string;
  loader: string;
  loaderVersion?: string;
  downloadFiles: number;
  overrideFiles: number;
  warnings: string[];
};

type HashLookup = {
  versionsByHashes(hashes: string[]): Promise<Map<string, ContentVersion>>;
};

const INCLUDED_DIRS = ['mods', 'resourcepacks', 'shaderpacks', 'config', 'datapacks', 'kubejs'] as const;
const MAX_FILES = 20000;
// Single files are streamed into the archive, never held in memory, so this
// cap only guards against pathological inputs. 256 MB rejected legitimate
// large mods (reactivemusic ~295 MB, resume7 acceptance), so the ceiling is
// 2 GiB — far above any real mod while still bounding a single entry.
const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;

type Candidate = { relativePath: string; absolutePath: string; sizeBytes: number };

async function collectCandidates(
  gameDir: string,
  warnings: string[],
  includeOptions = false
): Promise<Candidate[]> {
  const candidates: Candidate[] = [];
  // Real-path boundary (review finding F1): a top-level content directory
  // that is itself a symlink/junction must never be followed into saves/
  // or outside the instance, and every collected file's real path must
  // stay inside the instance and outside saves/.
  const realGameDir = await fs.realpath(gameDir).catch(() => path.resolve(gameDir));
  const realSaves = await fs.realpath(path.join(gameDir, 'saves')).catch(() => undefined);
  const insideBoundary = (realPath: string): boolean => {
    if (!isPathInside(realPath, realGameDir)) return false;
    if (realSaves && isPathInside(realPath, realSaves)) return false;
    return true;
  };
  async function walk(absoluteDir: string, relativeDir: string): Promise<void> {
    const entries = await fs.readdir(absoluteDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const absolutePath = path.join(absoluteDir, entry.name);
      const relativePath = `${relativeDir}/${entry.name}`;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        // MCEF (Chromium) extracts its ~230 MB runtime libraries into
        // mods/mcef-libraries on first launch. The pack path rules reject
        // the DLL/EXE half of that cache, so exporting the rest would ship
        // a partial cache that MCEF treats as already installed and then
        // crashes on the missing d3dcompiler_47.dll (resume9 acceptance).
        // The cache is fully regenerable: never export any of it.
        if (relativeDir === 'mods' && entry.name.toLowerCase() === 'mcef-libraries') {
          warnings.push('mods/mcef-libraries 是 MCEF 运行时缓存，已跳过（导入时尝试预取；未成功时首次启动游戏将联网获取）。');
          continue;
        }
        await walk(absolutePath, relativePath);
      }
      else if (entry.isFile()) {
        const stat = await fs.stat(absolutePath).catch(() => undefined);
        if (!stat) continue;
        if (stat.size > MAX_FILE_BYTES) { warnings.push(`${relativePath} 超过 2GB，已跳过。`); continue; }
        const realPath = await fs.realpath(absolutePath).catch(() => undefined);
        if (!realPath || !insideBoundary(realPath)) { warnings.push(`${relativePath} 指向实例之外或存档目录，已跳过。`); continue; }
        // Never export a path the importer itself would reject as
        // reserved (round 3 acceptance R3-EXPORT-3: MCEF runtime DLL/EXE
        // caches made our own export unimportable). One shared predicate
        // keeps the export scope and the import protection in agreement.
        try { safePackGamePath(relativePath); } catch { warnings.push(`${relativePath} 是启动器保留路径（可执行文件或受保护位置），已跳过。`); continue; }
        // The cap must trip on the (MAX_FILES+1)-th ELIGIBLE candidate,
        // wherever it lives: an early exit at a directory boundary let a
        // directory that ended exactly at the cap hide every later
        // directory's files (round 9 review R9-1).
        if (candidates.length >= MAX_FILES) throw new Error(`导出文件数量超过 ${MAX_FILES}，已停止导出，避免生成不完整的整合包。`);
        candidates.push({ relativePath, absolutePath, sizeBytes: stat.size });
      }
    }
  }
  for (const dir of INCLUDED_DIRS) {
    const absoluteDir = path.join(gameDir, dir);
    const lstat = await fs.lstat(absoluteDir).catch(() => undefined);
    if (!lstat) continue;
    if (lstat.isSymbolicLink()) { warnings.push(`${dir}/ 是符号链接，已跳过（导出不跟随顶层目录链接）。`); continue; }
    if (!lstat.isDirectory()) continue;
    const realDir = await fs.realpath(absoluteDir).catch(() => undefined);
    if (!realDir || !insideBoundary(realDir)) { warnings.push(`${dir}/ 解析到实例之外或存档目录，已跳过。`); continue; }
    await walk(absoluteDir, dir);
  }
  if (includeOptions) {
    const rootOptions = ['options.txt', 'optionsof.txt', 'optionsshaders.txt'];
    for (const fileName of rootOptions) {
      const absolutePath = path.join(gameDir, fileName);
      const lstat = await fs.lstat(absolutePath).catch(() => undefined);
      if (!lstat || lstat.isSymbolicLink() || !lstat.isFile()) continue;
      if (lstat.size > MAX_FILE_BYTES) continue;
      const realPath = await fs.realpath(absolutePath).catch(() => undefined);
      if (!realPath || !insideBoundary(realPath)) continue;
      try { safePackGamePath(fileName); } catch { continue; }
      candidates.push({ relativePath: fileName, absolutePath, sizeBytes: lstat.size });
    }
  }
  return candidates;
}

/**
 * Resolve an output directory through its nearest EXISTING ancestor
 * (review round 2, F1 residual): realpath of the parent fails when the
 * parent does not exist yet, and falling back to the lexical path lets
 * an ancestor junction point the eventual mkdir/write into the
 * instance. Resolve what exists, then append the missing segments.
 */
async function resolveNearestExistingDir(dir: string): Promise<string> {
  const segments: string[] = [];
  let current = path.resolve(dir);
  for (;;) {
    const real = await fs.realpath(current).catch(() => undefined);
    if (real) return segments.length ? path.join(real, ...segments) : real;
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(dir);
    segments.unshift(path.basename(current));
    current = parent;
  }
}

function isPathInside(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function loaderDependency(parsed: Awaited<ReturnType<typeof parseInstalledVersion>>): { key?: string; version?: string } {
  const wanted: Record<string, { key: string; prefixes: string[] }> = {
    // Modern Forge version JSONs declare fmlloader (its version reads
    // "1.20.1-47.3.33"); the legacy forge artifact carries the same
    // version string. Either identifies the loader version.
    forge: { key: 'forge', prefixes: ['net.minecraftforge:fmlloader:', 'net.minecraftforge:forge:'] },
    fabric: { key: 'fabric-loader', prefixes: ['net.fabricmc:fabric-loader:'] },
    neoforge: { key: 'neoforge', prefixes: ['net.neoforged:neoforge:', 'net.neoforged:forge:'] },
    quilt: { key: 'quilt-loader', prefixes: ['org.quiltmc:quilt-loader:'] }
  };
  const spec = wanted[parsed.loaderType];
  if (!spec) return {};
  const library = parsed.libraries.find(item => spec.prefixes.some(prefix => item.name.startsWith(prefix)));
  let version = library?.name.split(':')[2];
  if (!version && parsed.loaderType === 'neoforge') {
    const args = parsed.arguments?.game ?? [];
    for (let index = 0; index < args.length; index++) {
      const arg = args[index]!;
      if (arg === '--fml.neoForgeVersion' && typeof args[index + 1] === 'string') {
        version = args[index + 1];
        break;
      }
      if (arg.startsWith('--fml.neoForgeVersion=')) {
        version = arg.slice('--fml.neoForgeVersion='.length);
        break;
      }
    }
  }
  // Strip the "<minecraft>-" prefix Forge embeds in its artifact version;
  // mrpack dependencies declare the bare loader version ("47.3.33").
  if (version?.startsWith(`${parsed.minecraftVersion}-`)) version = version.slice(parsed.minecraftVersion.length + 1);
  return { key: spec.key, version };
}

/**
 * Exports an instance as a Modrinth-format .mrpack: files that Modrinth can
 * identify by SHA-512 become download entries, everything else is copied
 * into overrides/ verbatim. Saves, logs and caches are never included.
 */
export async function exportInstanceAsMrpack(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  outputPath: string;
  name?: string;
  version?: string;
  provider?: HashLookup;
  /** Friend share-pack mode: bundle all mods/configs/shaders/resourcepacks verbatim into overrides for 100% offline 1:1 reproduction. */
  bundleAllOverrides?: boolean;
  /** Include options.txt / optionsshaders.txt in the exported pack so friends inherit keybinds/video presets too. */
  includeOptions?: boolean;
}): Promise<MrpackExportResult> {
  const gameDir = getInstanceGameDirectory(options.minecraftRoot, options.versionId, options.gameDirectory);
  const parsed = await parseInstalledVersion(options.minecraftRoot, options.versionId);
  const warnings: string[] = [];
  const candidates = await collectCandidates(gameDir, warnings, Boolean(options.includeOptions));

  // Hash sequentially through streams: holding every candidate's bytes
  // in memory at once was the original reason for the aggregate size
  // budget that silently truncated real packs (R3-EXPORT-2). Peak extra
  // memory is now one file, read again only if it lands in overrides.
  type HashedCandidate = Candidate & { sha1: string; sha512: string };
  const hashed: HashedCandidate[] = [];
  for (const candidate of candidates) {
    const sha1 = createHash('sha1');
    const sha512 = createHash('sha512');
    for await (const chunk of createReadStream(candidate.absolutePath)) {
      sha1.update(chunk as Buffer);
      sha512.update(chunk as Buffer);
    }
    hashed.push({ ...candidate, sha1: sha1.digest('hex'), sha512: sha512.digest('hex') });
  }

  const identified = new Map<string, { version: ContentVersion; url: string }>();
  if (options.provider && hashed.length && !options.bundleAllOverrides) {
    try {
      const byHash = await options.provider.versionsByHashes(hashed.map(item => item.sha512));
      for (const item of hashed) {
        const version = byHash.get(item.sha512);
        const file = version?.files.find(entry => entry.hashes.sha512?.toLowerCase() === item.sha512);
        if (version && file?.url && file.name === path.posix.basename(item.relativePath)) {
          identified.set(item.relativePath, { version, url: file.url });
        }
      }
    } catch {
      warnings.push('未能连接 Modrinth 核对文件，全部文件已按原样打包（overrides）。');
    }
  }

  const dependency = loaderDependency(parsed);
  if (dependency.key && !dependency.version) warnings.push(`无法确定 ${dependency.key} 的版本，导出包未声明加载器版本。`);
  const name = (options.name?.trim() || options.versionId).slice(0, 120);
  const files: Array<Record<string, unknown>> = [];
  const overrides: HashedCandidate[] = [];
  for (const item of hashed) {
    const match = identified.get(item.relativePath);
    if (match && item.relativePath.startsWith('mods/') && item.relativePath.endsWith('.jar')) {
      files.push({
        path: item.relativePath,
        hashes: { sha1: item.sha1, sha512: item.sha512 },
        env: { client: 'required', server: 'required' },
        downloads: [match.url],
        fileSize: item.sizeBytes
      });
    } else overrides.push(item);
  }

  const index = {
    formatVersion: 1,
    game: 'minecraft',
    versionId: (options.version?.trim() || '1.0.0').slice(0, 40),
    name,
    summary: '',
    files,
    dependencies: {
      minecraft: parsed.minecraftVersion,
      ...(dependency.key && dependency.version ? { [dependency.key]: dependency.version } : {})
    }
  };

  // Output hardening (review finding F1, IPC side): never write through a
  // symlink, and never write the archive inside the instance it exports.
  const existingTarget = await fs.lstat(options.outputPath).catch(() => undefined);
  if (existingTarget?.isSymbolicLink()) throw new Error('导出目标是符号链接，已拒绝写入。');
  const realGameDirForOutput = await fs.realpath(gameDir).catch(() => path.resolve(gameDir));
  const realTargetDir = await resolveNearestExistingDir(path.dirname(options.outputPath));
  if (isPathInside(path.join(realTargetDir, path.basename(options.outputPath)), realGameDirForOutput)) {
    throw new Error('导出目标不能位于实例目录之内。');
  }
  await fs.mkdir(path.dirname(options.outputPath), { recursive: true });
  // Stream the archive to a temp file in the target directory and rename
  // it into place (round 9 review R9-2): the previous in-memory writer
  // accumulated the entire ZIP plus a full copy on close, so export
  // memory grew with the pack. Any read/compress/write failure removes
  // the temp file and leaves a previously exported pack untouched.
  const tempPath = `${options.outputPath}.tmp-${process.pid}-${randomUUID()}`;
  const fileStream = createWriteStream(tempPath, { flags: 'wx' });
  let streamError: unknown;
  fileStream.on('error', (error) => { streamError ??= error; });
  try {
    const writer = new ZipWriter(Writable.toWeb(fileStream) as WritableStream<Uint8Array>, { useWebWorkers: false });
    await writer.add('modrinth.index.json', new Uint8ArrayReader(Buffer.from(`${JSON.stringify(index, null, 2)}\n`)));
    for (const item of overrides) {
      await writer.add(`overrides/${item.relativePath}`, Readable.toWeb(createReadStream(item.absolutePath)) as ReadableStream<Uint8Array>);
    }
    await writer.close();
    await finished(fileStream);
    if (streamError) throw streamError;
    await fs.rename(tempPath, options.outputPath);
  } catch (error) {
    fileStream.destroy();
    // Wait for the handle to actually close before removing the temp
    // file; on Windows an immediate rm can race the still-open handle
    // and leave the temp behind.
    await finished(fileStream).catch(() => undefined);
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
  return {
    outputPath: options.outputPath,
    name,
    minecraftVersion: parsed.minecraftVersion,
    loader: parsed.loaderType,
    ...(dependency.version ? { loaderVersion: dependency.version } : {}),
    downloadFiles: files.length,
    overrideFiles: overrides.length,
    warnings
  };
}
