import { createHash, randomUUID } from 'node:crypto';
import { discardResponseBody, pipeResponseBodyToFile } from './safeFetchBody.js';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { open as openZip, readEntryBuffered, walkEntriesGenerator } from '@xmcl/unzip';
import { installationError } from './installationFiles.js';

export type TemurinProgress = (message: string, bytes?: number, totalBytes?: number) => void;

export interface TemurinAsset {
  major: number;
  releaseName: string;
  name: string;
  size: number;
  sha256: string;
  link: string;
}

const INSTALL_MARKER = '.temurin-ok';
const OWN_MARKER = '.temurin-own';
const MANIFEST_MARKER = '.temurin-manifest';
const API_TIMEOUT_MS = 20_000;
const DOWNLOAD_IDLE_TIMEOUT_MS = 60_000;

/** Exact major match only — do not map 16→17 (ensureJava requires installed.major === requested). */
const FEATURE_BY_MAJOR: Record<number, number> = {
  8: 8,
  17: 17,
  21: 21
};

export function temurinFeatureForMajor(major: number): number | undefined {
  return FEATURE_BY_MAJOR[major];
}

function combineSignals(signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const active = signals.filter((s): s is AbortSignal => !!s);
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  const any = (AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }).any;
  if (typeof any === 'function') return any(active);
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  for (const s of active) {
    if (s.aborted) {
      ctrl.abort();
      break;
    }
    s.addEventListener('abort', onAbort, { once: true });
  }
  return ctrl.signal;
}

async function assertUnlinkedAncestors(target: string, stopAt: string): Promise<void> {
  const root = path.resolve(stopAt);
  let current = path.resolve(target);
  for (;;) {
    let st;
    try {
      st = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
      st = undefined;
    }
    if (st?.isSymbolicLink()) {
      throw installationError('unsafe_runtime_path', 'Java 运行时目录是链接，已停止安装。');
    }
    if (st && !st.isDirectory() && path.resolve(current) !== path.resolve(target)) {
      throw installationError('unsafe_runtime_path', 'Java 运行时上级路径不是目录，已停止安装。');
    }
    if (path.resolve(current) === root) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

/**
 * Resolve a Windows x64 Temurin JRE zip via the Adoptium API.
 * Prefer the API (CDN links) over Chinese directory mirrors — TUNA/BFSU Adoptium
 * directory listings return 403; GitHub CDN via API is reachable here.
 */
export async function resolveTemurinWindowsJreAsset(
  major: number,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<TemurinAsset> {
  const feature = temurinFeatureForMajor(major);
  if (!feature) {
    throw installationError('needs_java', `暂不支持通过 Temurin 自动准备 Java ${major}。`);
  }
  const url =
    `https://api.adoptium.net/v3/assets/latest/${feature}/hotspot` +
    `?architecture=x64&image_type=jre&os=windows&vendor=eclipse`;
  const timed = combineSignals([signal, AbortSignal.timeout(API_TIMEOUT_MS)]);
  const res = await fetcher(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: timed
  });
  if (!res.ok) {
    throw installationError('network', `Adoptium API 返回 HTTP ${res.status}。`);
  }
  const payload = (await res.json()) as Array<{
    release_name?: string;
    binary?: {
      package?: { name?: string; size?: number; checksum?: string; link?: string };
    };
    binaries?: Array<{
      package?: { name?: string; size?: number; checksum?: string; link?: string };
    }>;
  }>;
  const first = Array.isArray(payload) ? payload[0] : undefined;
  const pkg = first?.binary?.package ?? first?.binaries?.[0]?.package;
  const sha256 = typeof pkg?.checksum === 'string' ? pkg.checksum.toLowerCase() : '';
  const link = typeof pkg?.link === 'string' ? pkg.link : '';
  const name = typeof pkg?.name === 'string' ? pkg.name : '';
  const size = typeof pkg?.size === 'number' ? pkg.size : 0;
  const releaseName = typeof first?.release_name === 'string' ? first.release_name : `jdk-${feature}`;
  if (!link || !/^https:\/\//i.test(link) || !sha256 || !/^[a-f0-9]{64}$/.test(sha256) || !name) {
    throw installationError('invalid_runtime', 'Adoptium API 返回了不完整的 Temurin 资源信息。');
  }
  // Bail before download when metadata major does not match the requested feature (P2-1).
  const majorFromName = Number((releaseName.match(/(?:jdk-|java-|temurin-?)(\d+)/i) || name.match(/(?:jdk|jre|OpenJDK)[^\d]*(\d+)/i) || [])[1]);
  if (Number.isFinite(majorFromName) && majorFromName > 0 && majorFromName !== feature) {
    throw installationError('needs_java', `Temurin 元数据主版本为 Java ${majorFromName}，与所需 Java ${feature} 不匹配。`);
  }
  return { major: feature, releaseName, name, size, sha256, link };
}

/** Candidate download URLs: official first; optional CN GitHub proxies when allowed. */
export function temurinDownloadCandidates(officialLink: string, allowThirdPartyProxies = false): string[] {
  const out = [officialLink];
  if (!allowThirdPartyProxies) return out;
  try {
    const u = new URL(officialLink);
    if (u.hostname === 'github.com' || u.hostname.endsWith('.githubusercontent.com')) {
      out.push(`https://ghfast.top/${officialLink}`);
      out.push(`https://mirror.ghproxy.com/${officialLink}`);
    }
  } catch {
    /* keep official only */
  }
  return out;
}

async function downloadToFile(
  url: string,
  dest: string,
  fetcher: typeof fetch,
  signal: AbortSignal | undefined,
  onProgress: TemurinProgress | undefined,
  expectedSize: number
): Promise<void> {
  const idle = new AbortController();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const bumpIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => idle.abort(installationError('network', 'Temurin 下载停滞超时。')), DOWNLOAD_IDLE_TIMEOUT_MS);
  };
  bumpIdle();
  const timed = combineSignals([signal, idle.signal]);
  try {
    const res = await fetcher(url, { method: 'GET', redirect: 'follow', signal: timed });
    if (!res.ok || !res.body) {
      await discardResponseBody(res.body);
      throw installationError('network', `Temurin 下载失败（HTTP ${res.status}）。`);
    }
    const total = Number(res.headers.get('content-length') ?? expectedSize) || expectedSize;
    await mkdir(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.part`;
    await rm(tmp, { force: true }).catch(() => undefined);
    let bytes = 0;
    try {
      bytes = await pipeResponseBodyToFile(res.body, tmp, {
        signal: timed,
        maxBytes: expectedSize > 0 ? expectedSize + 1024 : undefined,
        unlinkOnError: true,
        onBytes: (n) => {
          bytes = n;
          bumpIdle();
          onProgress?.('正在从 Eclipse Temurin 下载 Java 运行环境…', n, total);
        }
      });
    } catch (error) {
      try { idle.abort(error instanceof Error ? error : undefined); } catch { /* ignore */ }
      await rm(tmp, { force: true }).catch(() => undefined);
      const msg = error instanceof Error ? error.message : String(error);
      if (/download exceeded maxBytes/i.test(msg)) {
        throw installationError('invalid_runtime', 'Temurin 下载超过声明大小，已中止。');
      }
      throw error;
    }
    if (expectedSize > 0 && bytes > expectedSize + 1024) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw installationError('invalid_runtime', 'Temurin 下载超过声明大小，已中止。');
    }
    await rename(tmp, dest);
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
  }
}

export async function verifySha256File(filePath: string, expectedHex: string): Promise<void> {
  const hash = createHash('sha256');
  const buf = await readFile(filePath);
  hash.update(buf);
  const digest = hash.digest('hex');
  if (digest !== expectedHex.toLowerCase()) {
    throw installationError('invalid_runtime', 'Temurin Java 压缩包校验失败。');
  }
}
async function extractZip(zipPath: string, destination: string, onProgress?: TemurinProgress, signal?: AbortSignal): Promise<void> {
  await mkdir(destination, { recursive: true });
  const zip = await openZip(zipPath);
  try {
    let entries = 0;
    for await (const entry of walkEntriesGenerator(zip)) {
      signal?.throwIfAborted();
      const name = entry.fileName.replace(/\\/g, '/');
      if (!name || name.endsWith('/')) continue;
      if (name.includes('..') || path.isAbsolute(name) || name.includes(':')) {
        throw installationError('invalid_runtime', 'Temurin 压缩包包含不安全路径。');
      }
      const target = path.join(destination, name);
      await mkdir(path.dirname(target), { recursive: true });
      const data = await readEntryBuffered(zip, entry);
      await writeFile(target, data);
      entries += 1;
      if (entries % 25 === 0) onProgress?.(`正在解压 Java 运行环境…（${entries} 个文件）`);
    }
    onProgress?.(`正在解压 Java 运行环境…（${entries} 个文件）`);
  } finally {
    zip.close();
  }
}

async function findJavaExe(root: string): Promise<string | undefined> {
  const { readdir } = await import('node:fs/promises');
  async function walk(dir: string, depth: number): Promise<string | undefined> {
    if (depth > 6) return undefined;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isFile() && e.name.toLowerCase() === 'java.exe') return p;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const hit = await walk(path.join(dir, e.name), depth + 1);
      if (hit) return hit;
    }
    return undefined;
  }
  return walk(root, 0);
}


async function countFilesUnder(root: string): Promise<number> {
  const { readdir } = await import('node:fs/promises');
  let n = 0;
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 12) return;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const pth = path.join(dir, e.name);
      if (e.isFile() && e.name !== INSTALL_MARKER && e.name !== OWN_MARKER && e.name !== MANIFEST_MARKER) n += 1;
      else if (e.isDirectory() && e.name !== '.' && e.name !== '..') await walk(pth, depth + 1);
    }
  }
  await walk(root, 0);
  return n;
}



async function writeLinkSafeText(target: string, contents: string): Promise<void> {
  try {
    const st = await lstat(target);
    if (st.isSymbolicLink()) {
      throw installationError('unsafe_runtime_path', 'Java 运行时标记是链接，已停止安装。');
    }
  } catch (error) {
    if ((error as { code?: string })?.code === 'unsafe_runtime_path') throw error;
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      // Still attempt unlink/replace below for non-ENOENT lstat failures.
    }
  }
  // Unlink first so an existing hard link is not truncated in place (Codex P1).
  await rm(target, { force: true }).catch(() => undefined);
  const tmp = `${target}.${randomUUID()}.tmp`;
  await writeFile(tmp, contents, { encoding: 'utf8', flag: 'wx' });
  try {
    await rename(tmp, target);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function listRuntimeFiles(root: string): Promise<string[]> {
  const { readdir } = await import('node:fs/promises');
  const out: string[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 12) return;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const pth = path.join(dir, e.name);
      if (e.isFile()) {
        if (e.name === INSTALL_MARKER || e.name === OWN_MARKER || e.name === MANIFEST_MARKER) continue;
        out.push(pth);
      } else if (e.isDirectory() && e.name !== '.' && e.name !== '..') {
        await walk(pth, depth + 1);
      }
    }
  }
  await walk(root, 0);
  return out;
}

async function buildExtractedManifest(root: string): Promise<{ files: Record<string, string>; treeDigest: string }> {
  const files: Record<string, string> = {};
  const listed = await listRuntimeFiles(root);
  listed.sort((a, b) => a.localeCompare(b));
  const tree = createHash('sha256');
  for (const abs of listed) {
    const rel = path.relative(root, abs).replace(/\\/g, '/');
    const digest = createHash('sha256').update(await readFile(abs)).digest('hex');
    files[rel] = digest;
    tree.update(rel);
    tree.update('\0');
    tree.update(digest);
    tree.update('\n');
  }
  return { files, treeDigest: tree.digest('hex') };
}

async function verifyExtractedManifest(root: string, expected: Record<string, string>): Promise<boolean> {
  const keys = Object.keys(expected);
  if (keys.length === 0) return false;
  for (const rel of keys) {
    if (rel.includes('..') || path.isAbsolute(rel) || rel.includes(':')) return false;
    const abs = path.join(root, rel);
    let body: Buffer;
    try { body = await readFile(abs); } catch { return false; }
    const digest = createHash('sha256').update(body).digest('hex');
    if (digest !== expected[rel]) return false;
  }
  const actual = await listRuntimeFiles(root);
  if (actual.length !== keys.length) return false;
  return true;
}

async function directoryHasForeignContent(destination: string): Promise<boolean> {
  const { readdir } = await import('node:fs/promises');
  try {
    const entries = await readdir(destination);
    if (entries.length === 0) return false;
    // Owned if our own/in-progress marker is present.
    if (entries.includes(OWN_MARKER) || entries.includes(INSTALL_MARKER) || entries.includes(MANIFEST_MARKER)) return false;
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Download + verify + extract a Temurin Windows x64 JRE into destinationRoot.
 * Returns absolute path to java.exe. Does not modify any foreign launcher installs.
 */
export async function installTemurinWindowsJre(options: {
  major: number;
  destinationRoot: string;
  minecraftRoot?: string;
  allowThirdPartyProxies?: boolean;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
  onProgress?: TemurinProgress;
}): Promise<{ javaPath: string; asset: TemurinAsset; destination: string }> {
  const fetcher = options.fetcher ?? fetch;
  const stopAt = options.minecraftRoot ?? options.destinationRoot;
  await assertUnlinkedAncestors(options.destinationRoot, stopAt);

  const asset = await resolveTemurinWindowsJreAsset(options.major, fetcher, options.signal);
  const safeRelease = asset.releaseName.replace(/[^A-Za-z0-9._+-]/g, '_').slice(0, 80);
  const destination = path.join(options.destinationRoot, `temurin-jre-${asset.major}-${safeRelease}`);
  const zipPath = path.join(options.destinationRoot, `_download`, `${safeRelease}.zip`);

  await assertUnlinkedAncestors(destination, stopAt);
  await assertUnlinkedAncestors(path.dirname(zipPath), stopAt);

  const markerPath = path.join(destination, INSTALL_MARKER);
  const ownPath = path.join(destination, OWN_MARKER);
  const existing = await findJavaExe(destination);
  const manifestPath = path.join(destination, MANIFEST_MARKER);
  if (existing) {
    try {
      const markerRaw = await readFile(markerPath, 'utf8');
      const [digestLine, countLine, treeLine] = markerRaw.split(/\r?\n/);
      const digest = (digestLine || '').trim().toLowerCase();
      const expectedCount = Number((countLine || '').trim());
      const expectedTree = (treeLine || '').trim().toLowerCase();
      if (digest === asset.sha256.toLowerCase()) {
        const actualCount = await countFilesUnder(destination);
        const manifestRaw = await readFile(manifestPath, 'utf8');
        const parsed = JSON.parse(manifestRaw) as { files?: Record<string, string>; treeDigest?: string };
        const files = parsed?.files && typeof parsed.files === 'object' ? parsed.files : undefined;
        // Archive digest + file count + per-file SHA-256 manifest (Codex P2).
        if (
          Number.isFinite(expectedCount) &&
          expectedCount > 0 &&
          actualCount >= expectedCount &&
          files &&
          expectedTree &&
          /^[a-f0-9]{64}$/.test(expectedTree) &&
          typeof parsed.treeDigest === 'string' &&
          parsed.treeDigest.toLowerCase() === expectedTree &&
          await verifyExtractedManifest(destination, files)
        ) {
          return { javaPath: existing, asset, destination };
        }
      }
    } catch {
      /* incomplete / corrupted prior extract — may reinstall if we own it */
    }
  }

  if (await directoryHasForeignContent(destination)) {
    throw installationError('runtime_conflict', '目标 Java 运行时目录已有内容且非本安装器创建，已停止覆盖。');
  }

  await mkdir(path.dirname(zipPath), { recursive: true });
  let downloaded = false;
  let lastError: unknown;
  for (const url of temurinDownloadCandidates(asset.link, options.allowThirdPartyProxies === true)) {
    try {
      options.onProgress?.('正在从 Eclipse Temurin 下载 Java 运行环境…', 0, asset.size);
      await downloadToFile(url, zipPath, fetcher, options.signal, options.onProgress, asset.size);
      options.signal?.throwIfAborted();
      options.onProgress?.('正在校验 Java 压缩包…');
      options.signal?.throwIfAborted();
      // Verify inside the candidate loop so a bad proxy body does not skip remaining URLs (Codex P2).
      await verifySha256File(zipPath, asset.sha256);
      downloaded = true;
      break;
    } catch (error) {
      lastError = error;
      await rm(zipPath, { force: true }).catch(() => undefined);
      options.signal?.throwIfAborted();
    }
  }
  if (!downloaded) {
    throw lastError ?? installationError('network', 'Temurin Java 下载失败。');
  }

  options.signal?.throwIfAborted();
  options.onProgress?.('正在解压 Java 运行环境…');
  options.signal?.throwIfAborted();
  await assertUnlinkedAncestors(destination, stopAt);
  // Claim ownership before any destructive cleanup of an installer-owned tree.
  await mkdir(destination, { recursive: true });
  await writeLinkSafeText(ownPath, `temurin${asset.sha256}\n`);
  // Remove previous owned contents except the ownership marker, then extract.
  {
    const { readdir } = await import('node:fs/promises');
    let entries: string[] = [];
    try { entries = await readdir(destination); } catch { entries = []; }
    for (const name of entries) {
      if (name === OWN_MARKER) continue;
      await rm(path.join(destination, name), { recursive: true, force: true });
    }
  }
  await extractZip(zipPath, destination, options.onProgress, options.signal);
  options.signal?.throwIfAborted();
  const fileCount = await countFilesUnder(destination);
  const manifest = await buildExtractedManifest(destination);
  await writeFile(manifestPath, `${JSON.stringify({ files: manifest.files, treeDigest: manifest.treeDigest })}\n`, 'utf8');
  await writeFile(path.join(destination, INSTALL_MARKER), `${asset.sha256}\n${fileCount}\n${manifest.treeDigest}\n`, 'utf8');
  await rm(zipPath, { force: true }).catch(() => undefined);

  const javaPath = await findJavaExe(destination);
  if (!javaPath) {
    throw installationError('invalid_runtime', 'Temurin 解压后未找到 java.exe。');
  }
  return { javaPath, asset, destination };
}
