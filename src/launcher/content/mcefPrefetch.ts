import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ZipReader } from '@zip.js/zip.js/index-native.js';
import { list, extract } from 'tar';
import { NodeRandomAccessReader } from '../../localization/nodeRandomAccessReader.js';
import { readBoundedArchiveEntry } from '../../localization/boundedArchiveEntryReader.js';
import { assertRegularDirectory, hashContentFile, resolveContentTarget } from './contentHttp.js';
import { knownMcefRuntime } from './mcefKnownRuntime.js';

const ORIGIN = 'https://mcef-download.cinemamod.com';
const PLATFORM = 'windows_amd64';
const REQUIRED = ['d3dcompiler_47.dll', 'libGLESv2.dll', 'libEGL.dll', 'chrome_elf.dll', 'libcef.dll', 'jcef.dll',
  'jcef_helper.exe', 'icudtl.dat', 'resources.pak', 'chrome_100_percent.pak', 'chrome_200_percent.pak'];
const WARNING = 'MCEF 运行时未能预取，整合包已导入成功；首次启动游戏仍需联网获取运行时。';
type Inventory = { commit: string; archiveSha256: string; checksumSha256: string; files: Array<{ path: string; size: number; sha256: string }> };
export type McefPrefetchResult = { status: 'absent' | 'cached' | 'downloaded' | 'warning'; warning?: string };
export type McefPrefetchOptions = { gameDir: string; files: string[]; signal: AbortSignal; fetch?: typeof fetch;
  javaPath?: string; platform?: string; arch?: string; timeoutMs?: number; onProgress?: (message: string, bytes: number) => void };

export async function isX64Java(javaPath: string): Promise<boolean> {
  const file = await fs.open(javaPath, 'r');
  try {
    const header = Buffer.alloc(64); if ((await file.read(header, 0, 64, 0)).bytesRead !== 64 || header.toString('ascii', 0, 2) !== 'MZ') return false;
    const offset = header.readUInt32LE(60); if (offset < 64 || offset > 1024 * 1024) return false;
    const pe = Buffer.alloc(6); if ((await file.read(pe, 0, 6, offset)).bytesRead !== 6) return false;
    return pe.readUInt32LE(0) === 0x4550 && pe.readUInt16LE(4) === 0x8664;
  } finally { await file.close(); }
}

async function usesOfficialMirror(gameDir: string): Promise<boolean> {
  try {
    const file = await resolveContentTarget(gameDir, 'config/mcef/mcef.properties');
    if ((await fs.stat(file)).size > 65536) return false;
    const text = await fs.readFile(file, 'utf8');
    const value = /^\s*download-mirror\s*[=:]\s*(.*)$/m.exec(text)?.[1]?.trim()
      .replace(/\\u([a-f\d]{4})/gi, (_match, digits: string) => String.fromCharCode(parseInt(digits, 16)))
      .replace(/\\([:=\\ ])/g, '$1');
    return value === ORIGIN;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return true;
    throw error;
  }
}

/** Inspect only the imported, enabled JAR inventory; never recurse through saves or unrelated instances. */
export async function detectMcef(gameDir: string, files: string[]): Promise<string | undefined> {
  const commits = new Set<string>();
  for (const relative of files.filter(name => /^mods\/[^/]+\.jar$/i.test(name))) {
    const file = await resolveContentTarget(gameDir, relative);
    const reader = new NodeRandomAccessReader(file);
    await reader.init();
    const zip = new ZipReader(reader, { useWebWorkers: false });
    try {
      const entries = await zip.getEntries();
      const metadata = entries.find(entry => entry.filename === 'META-INF/mods.toml')
        ?? entries.find(entry => entry.filename === 'fabric.mod.json');
      if (!metadata || metadata.directory) continue;
      const text = (await readBoundedArchiveEntry(metadata, { maxBytes: 1024 * 1024 })).text;
      const isMcef = metadata.filename === 'fabric.mod.json' ? JSON.parse(text).id === 'mcef'
        : [...text.matchAll(/^\s*\[\[mods\]\]\s*$([\s\S]*?)(?=^\s*\[|$(?![\s\S]))/gm)]
          .some(section => /^\s*modId\s*=\s*["']mcef["']\s*(?:#.*)?$/m.test(section[1]));
      if (!isMcef) continue;
      const manifest = entries.find(entry => entry.filename === 'META-INF/MANIFEST.MF');
      const content = manifest && !manifest.directory ? (await readBoundedArchiveEntry(manifest, { maxBytes: 65536 })).text : '';
      const commit = /^java-cef-commit:\s*([a-f0-9]{40})\s*$/im.exec(content.replace(/\r?\n /g, ''))?.[1];
      if (!commit) throw new Error('Unsupported MCEF runtime manifest');
      commits.add(commit.toLowerCase());
    } catch (error) {
      // Non-ZIP mod fixtures/unrelated damaged jars are not MCEF. A named MCEF
      // jar must produce an explicit warning rather than silently claim absence.
      if (/mcef/i.test(relative) || error instanceof Error && error.message === 'Unsupported MCEF runtime manifest') throw error;
    } finally { try { await zip.close(); } finally { await reader.close(); } }
  }
  if (commits.size > 1) throw new Error('Conflicting MCEF runtime versions');
  return [...commits][0];
}

export function parseMcefChecksum(text: string): string {
  // Upstream Windows builds publish PowerShell Format-Table output, not sha256sum.
  const values = text.match(/\b[a-f\d]{64}\b/gi);
  if (values?.length !== 1) throw new Error('Invalid MCEF checksum');
  return values[0].toLowerCase();
}

async function regularFile(file: string) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0) throw new Error('Invalid runtime file');
  return stat;
}

/** Our verified inventory is stronger than MCEF's checksum-marker-only cache test. */
export async function isMcefCacheComplete(cache: string, commit: string): Promise<boolean> {
  try {
    await assertRegularDirectory(cache);
    const markerPath = path.join(cache, '.companion-mcef.json');
    // The verified upstream manifest also adopts complete game-created caches,
    // without requiring a previous launcher import or another 124 MB download.
    let record: Inventory;
    if (commit === knownMcefRuntime.commit) record = knownMcefRuntime;
    else {
      if ((await regularFile(markerPath)).size > 1024 * 1024) return false;
      record = JSON.parse(await fs.readFile(markerPath, 'utf8')) as Inventory;
    }
    if (record.commit !== commit || !/^[a-f\d]{64}$/.test(record.archiveSha256) || !Array.isArray(record.files)
      || record.files.length < REQUIRED.length || record.files.length > 4096) return false;
    const checksum = await resolveContentTarget(cache, `${PLATFORM}.tar.gz.sha256`);
    if ((await regularFile(checksum)).size > 65536 || parseMcefChecksum(await fs.readFile(checksum, 'utf8')) !== record.archiveSha256
      || await hashContentFile(checksum) !== record.checksumSha256) return false;
    const names = new Set(record.files.map(file => file.path));
    if (names.size !== record.files.length || record.files.some(file => !file.path.startsWith(`${PLATFORM}/`))) return false;
    if (!REQUIRED.every(name => names.has(`${PLATFORM}/${name}`)) || !record.files.some(file => /^windows_amd64\/locales\/[^/]+\.pak$/.test(file.path))) return false;
    for (const file of record.files) {
      if (!Number.isSafeInteger(file.size) || file.size <= 0 || !/^[a-f\d]{64}$/.test(file.sha256)) return false;
      const target = await resolveContentTarget(cache, file.path);
      if ((await regularFile(target)).size !== file.size || await hashContentFile(target) !== file.sha256) return false;
    }
    return true;
  } catch { return false; }
}

async function fetchBounded(url: string, target: string, max: number, signal: AbortSignal, fetcher: typeof fetch, progress: (bytes: number) => void) {
  const response = await fetcher(url, { signal, redirect: 'error' });
  if (!response.ok || !response.body) throw new Error('MCEF download unavailable');
  let size = 0;
  await pipeline(Readable.fromWeb(response.body as never), new Transform({ transform(chunk: Buffer, _encoding, callback) {
    size += chunk.length;
    if (size > max) return callback(new Error('MCEF download too large'));
    progress(chunk.length); callback(null, chunk);
  } }), createWriteStream(target, { flags: 'wx' }), { signal });
  if (size === 0) throw new Error('Empty MCEF download');
}

export async function extractMcefArchive(archive: string, destination: string, signal: AbortSignal): Promise<Inventory['files']> {
  const files: Array<{ path: string; size: number }> = [];
  const names = new Set<string>(); let total = 0; let invalid = false;
  const parser = list({ strict: true, onReadEntry(entry) {
    const name = entry.path.replace(/^\.\//, '').replace(/\/$/, '');
    if (!name || name === '.') return;
    const parts = name.split('/');
    if (parts[0] !== PLATFORM || parts.some(part => !part || part === '..' || /[\\:\x00-\x1f]/.test(part))
      || !['File', 'Directory'].includes(entry.type) || names.has(name.toLowerCase()) || names.size >= 4096) { invalid = true; parser.abort(new Error('Unsafe MCEF archive')); return; }
    names.add(name.toLowerCase());
    if (entry.type === 'File') { total += entry.size; files.push({ path: name, size: entry.size }); }
    if (total > 1024 ** 3 || entry.size > 512 * 1024 ** 2) { invalid = true; parser.abort(new Error('Oversized MCEF archive')); }
  } });
  await pipeline(createReadStream(archive), parser, { signal });
  signal.throwIfAborted();
  if (invalid || !REQUIRED.every(name => files.some(file => file.path === `${PLATFORM}/${name}`))
    || !files.some(file => /^windows_amd64\/locales\/[^/]+\.pak$/.test(file.path))) throw new Error('Incomplete or unsafe MCEF archive');
  await pipeline(createReadStream(archive), extract({ cwd: destination, strict: true, preservePaths: false, noChmod: true, noMtime: true }), { signal });
  const inventory: Inventory['files'] = [];
  for (const file of files) {
    signal.throwIfAborted();
    const target = await resolveContentTarget(destination, file.path);
    if ((await regularFile(target)).size !== file.size) throw new Error('MCEF extraction incomplete');
    inventory.push({ ...file, sha256: await hashContentFile(target) });
  }
  return inventory;
}

/** Optional post-import work: every failure (including cancel during prefetch) leaves the imported pack ready. */
export async function prefetchMcef(options: McefPrefetchOptions): Promise<McefPrefetchResult> {
  let staging: string | undefined;
  let detail = '';
  try {
    const commit = await detectMcef(options.gameDir, options.files);
    if (!commit) return { status: 'absent' };
    options.onProgress?.('正在检查 MCEF 运行时缓存', 0);
    if ((options.platform ?? process.platform) !== 'win32' || (options.arch ?? process.arch) !== 'x64') throw new Error('Unsupported MCEF platform');
    if (options.javaPath && !await isX64Java(options.javaPath)) { detail = '当前 Java 不是已确认的 Windows x64 运行时，已跳过预取。'; throw new Error('Unsupported JVM architecture'); }
    if (!await usesOfficialMirror(options.gameDir)) { detail = '整合包配置了自定义或未知 MCEF 镜像，已保留原配置并跳过官方源预取。'; throw new Error('Custom MCEF mirror'); }
    const mods = await assertRegularDirectory(path.join(options.gameDir, 'mods'));
    const cache = path.join(mods, 'mcef-libraries');
    if (await isMcefCacheComplete(cache, commit)) return { status: 'cached' };
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs ?? 10 * 60 * 1000)]);
    signal.throwIfAborted();
    staging = await fs.mkdtemp(path.join(mods, '.mcef-prefetch-'));
    const checksumFile = `${PLATFORM}.tar.gz.sha256`;
    const url = `${ORIGIN}/java-cef-builds/${commit}/${PLATFORM}.tar.gz`;
    const fetcher = options.fetch ?? fetch;
    await fetchBounded(`${url}.sha256`, path.join(staging, checksumFile), 65536, signal, fetcher, () => {});
    const sha256 = parseMcefChecksum(await fs.readFile(path.join(staging, checksumFile), 'utf8'));
    const archive = path.join(staging, 'runtime.tar.gz');
    await fetchBounded(url, archive, 512 * 1024 ** 2, signal, fetcher,
      bytes => options.onProgress?.('正在预取 MCEF 运行时（取消将跳过预取，保留导入结果）', bytes));
    if (await hashContentFile(archive) !== sha256) throw new Error('MCEF checksum mismatch');
    options.onProgress?.('正在校验并展开 MCEF 运行时', 0);
    const files = await extractMcefArchive(archive, staging, signal);
    await fs.rm(archive);
    await fs.writeFile(path.join(staging, '.companion-mcef.json'), JSON.stringify({ commit, archiveSha256: sha256,
      checksumSha256: await hashContentFile(path.join(staging, checksumFile)), files } satisfies Inventory));
    if (!await isMcefCacheComplete(staging, commit)) throw new Error('MCEF runtime validation failed');
    signal.throwIfAborted();
    // Preserve pre-existing caches on replacement/failure; never merge partial files.
    let backup: string | undefined;
    try { await fs.lstat(cache); await assertRegularDirectory(cache); backup = path.join(mods, `.mcef-backup-${randomUUID()}`); await fs.rename(cache, backup); }
    catch (error) { if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error; }
    try { await fs.rename(staging, cache); staging = undefined; }
    catch (error) { if (backup) await fs.rename(backup, cache); throw error; }
    return { status: 'downloaded' };
  } catch { return { status: 'warning', warning: `${detail}${WARNING}` }; }
  finally { if (staging) await fs.rm(staging, { recursive: true, force: true }).catch(() => {}); }
}
