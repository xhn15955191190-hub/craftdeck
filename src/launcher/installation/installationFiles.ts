import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, constants } from 'node:fs';
import { lstat, realpath, mkdir, open, rename, copyFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export class GameInstallationError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'GameInstallationError'; }
}
export function installationError(code: string, message: string): GameInstallationError { return new GameInstallationError(code, message); }

/** Both official and BMCLAPI failed for a download step. */
export function sourcesUnavailableError(message =
  '官方源和 BMCLAPI 镜像都连不上，请检查网络后重试；也可稍后重试或切换下载源。'
): GameInstallationError {
  return installationError('sources_unavailable', message);
}

/** Official-only / no-mirror-candidate artifact could not be fetched. */
export function officialSourceUnavailableError(message =
  '官方源连不上，请检查网络后重试。'
): GameInstallationError {
  return installationError('official_source_unavailable', message);
}

/** Pick the player-visible exhausted-download error from actual URL candidates. */
export function downloadExhaustedError(hasMirrorCandidate: boolean): GameInstallationError {
  return hasMirrorCandidate ? sourcesUnavailableError() : officialSourceUnavailableError();
}
export function hasCode(error: unknown, code: string): boolean { return Boolean(error && typeof error === 'object' && 'code' in error && error.code === code); }

/** Prefer mirror_rate_limited through AggregateError nests (downloadMultiple wrappers). */
export function extractMirrorRateLimitedError(error: unknown): GameInstallationError | undefined {
  if (hasCode(error, 'mirror_rate_limited') && error instanceof GameInstallationError) return error;
  if (error instanceof AggregateError) {
    for (const item of error.errors ?? []) {
      const found = extractMirrorRateLimitedError(item);
      if (found) return found;
    }
  }
  return undefined;
}

/** DNS / connect / TLS / undici transport failures (and fetchText catalog_unavailable). */
const NETWORK_TRANSPORT_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED',
  'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'catalog_unavailable',
]);

export function isNetworkTransportError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if ('code' in error) {
    const code = String((error as { code: unknown }).code ?? '');
    if (NETWORK_TRANSPORT_CODES.has(code)) return true;
  }
  if (error instanceof TypeError && /fetch failed|network/i.test(error.message)) return true;
  return false;
}

/** Official-only metadata/catalog fetch: map transport failures to the official Chinese copy. */
export function mapOfficialOnlyFetchError(error: unknown): never {
  if (hasCode(error, 'official_source_unavailable') || hasCode(error, 'sources_unavailable')) throw error;
  if (error instanceof GameInstallationError) {
    if (isNetworkTransportError(error)) throw officialSourceUnavailableError();
    throw error;
  }
  if (isNetworkTransportError(error)) throw officialSourceUnavailableError();
  throw error;
}
export function localAbsolute(value: string): string {
  if (!path.isAbsolute(value) || /^[\\/]{2}/.test(value) || /[\u0000-\u001f\u007f]/.test(value)
    || (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(value))) throw installationError('invalid_path', '请选择本机绝对目录。');
  const resolved = path.resolve(value);
  if (/[<>:"|?*]/.test(resolved.slice(process.platform === 'win32' ? 2 : 0))) throw installationError('invalid_path', '目录包含无效字符。');
  return resolved;
}
export function inside(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
export function samePath(a: string, b: string): boolean { return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b; }
/** Every existing ancestor must be a real directory; mkdir never follows a user-provided junction. */
export async function safeDirectory(value: string, create = false): Promise<string> {
  const resolved = localAbsolute(value);
  const ancestors: string[] = [];
  let current = resolved;
  for (;;) { ancestors.unshift(current); const parent = path.dirname(current); if (parent === current) break; current = parent; }
  for (const directory of ancestors) {
    let stat;
    try { stat = await lstat(directory); }
    catch (error) {
      if (!create || !hasCode(error, 'ENOENT')) throw error;
      await mkdir(directory); stat = await lstat(directory);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink() || !samePath(await realpath(directory), directory)) {
      throw installationError('unsafe_path', '安装目录或上级目录不是常规目录，不能使用链接。');
    }
  }
  return resolved;
}
export async function exists(target: string): Promise<boolean> { try { await lstat(target); return true; } catch (error) { if (hasCode(error, 'ENOENT')) return false; throw error; } }
export async function readBoundedJson(filePath: string, limit = 1024 * 1024): Promise<unknown> {
  const before = await lstat(filePath);
  if (!before.isFile() || before.isSymbolicLink()) throw installationError('invalid_state', '安装记录不是常规文件。');
  const file = await open(filePath, 'r');
  try {
    const stat = await file.stat();
    if (stat.ino !== before.ino || stat.dev !== before.dev || stat.size > limit) throw installationError('invalid_state', '安装记录超过上限或已变化。');
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > limit) throw installationError('invalid_state', '安装记录超过大小上限。');
    return JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
  } finally { await file.close(); }
}
export async function atomicJson(filePath: string, value: unknown): Promise<void> {
  await safeDirectory(path.dirname(filePath), true);
  if (await exists(filePath)) {
    const stat = await lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw installationError('invalid_state', '安装记录目标不是常规文件。');
  }
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  await rename(temporary, filePath);
}
export async function hashFile(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}
export async function validateOutputTree(directory: string, signal: AbortSignal): Promise<void> {
  let count = 0;
  const visit = async (filePath: string): Promise<void> => {
    signal.throwIfAborted();
    if (++count > 200_000) throw installationError('resource_limit', '安装输出文件数量超过上限。');
    const stat = await lstat(filePath);
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) throw installationError('unsafe_install_output', '安装输出包含链接或非常规文件，已停止提交。');
    if (stat.isDirectory()) for (const name of await readdir(filePath)) await visit(path.join(filePath, name));
  };
  await visit(directory);
}
/** Promote cache files without overwriting anything. Different existing content is a hard conflict. */
export async function mergeNewFiles(source: string, destination: string, signal: AbortSignal, options: { existingDirectoryMustBeComplete?: boolean } = {}): Promise<void> {
  if (!await exists(source)) return;
  await safeDirectory(source);
  const destinationExisted = await exists(destination);
  await safeDirectory(destination, true);
  let count = 0;
  const visit = async (from: string, to: string) => {
    signal.throwIfAborted();
    if (++count > 200_000) throw installationError('resource_limit', '安装文件数量超过上限。');
    const stat = await lstat(from);
    if (stat.isSymbolicLink()) throw installationError('unsafe_install_output', '安装输出包含链接，已停止提交。');
    if (stat.isDirectory()) {
      if (destinationExisted && options.existingDirectoryMustBeComplete && !await exists(to)) throw installationError('existing_version_conflict', '已有基础版本不完整，未覆盖原版本，请选择新的 Minecraft 根目录。');
      await safeDirectory(to, true);
      for (const name of await readdir(from)) await visit(path.join(from, name), path.join(to, name));
    } else if (stat.isFile()) {
      if (await exists(to)) {
        const existing = await lstat(to);
        if (!existing.isFile() || existing.isSymbolicLink() || existing.size !== stat.size || await hashFile(from) !== await hashFile(to)) {
          throw installationError('existing_file_conflict', '安装资源与已有文件冲突，未覆盖原文件。');
        }
      } else {
        if (destinationExisted && options.existingDirectoryMustBeComplete) throw installationError('existing_version_conflict', '已有基础版本不完整，未覆盖原版本，请选择新的 Minecraft 根目录。');
        await safeDirectory(path.dirname(to), true);
        await copyFile(from, to, constants.COPYFILE_EXCL);
      }
    } else throw installationError('unsafe_install_output', '安装输出不是常规文件。');
  };
  for (const name of await readdir(source)) await visit(path.join(source, name), path.join(destination, name));
}

export function redactDiagnosticText(value: string): string {
  // Decode unicode escapes first, so escaped key spellings (pass\u0077ord)
  // and escaped quotes become visible to the rules below. This is a
  // redacted diagnostic, not a verbatim record, so normalization is safe.
  const decoded = value.replace(/\\u([0-9a-fA-F]{4})/g, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return decoded
    // URL userinfo (https://user:pass@host) — the password sits before the @.
    .replace(/((?:https?|ftp):\/\/)[^\s/@]+(?::[^\s/@]*)?@/gi, '$1***@')
    // URL query strings may carry tokens.
    .replace(/((?:https?|ftp):\/\/[^\s?'"<>]+)\?[^\s'"<>]*/g, '$1')
    // Authorization headers: mask the whole value — scheme AND credential.
    .replace(/\bauthorization\b[^\r\n;,]*/gi, 'Authorization: ***')
    // A wrapped header can leave the credential alone on the next line;
    // mask a lone token on the line right after an Authorization line.
    .replace(/(Authorization: \*\*\*\r?\n)[ \t]*\S+[ \t]*(?=\r?\n|$)/g, '$1***')
    // Bare auth scheme values anywhere else (e.g. inside a copied header line).
    .replace(/\b(bearer|basic)\s+\S+/gi, '$1 ***')
    // Credential assignments in every quoting dialect: plain, JSON
    // ("password": "…"), single-quoted keys, and double-serialized JSON
    // where the quotes themselves are escaped (\"). Quoted values match
    // greedily to the last quote on the line: after the \u decode above,
    // a value that contained an escaped quote (\u0022) reads as several
    // quoted fragments, and only the greedy span covers all of them.
    .replace(/\b(token|api[-_ ]?key|secret|password|passwd)\\?["']?\s*[:=]\s*(\\"(?:[^"\\]|\\.)*\\"|".*"|'.*'|\S+)/gi, '$1=***')
    // Dotted credential shapes (a.b.c with substantive segments), e.g. a
    // token left alone on its own line after a split header.
    .replace(/\b[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]{4,}){2,}\b/g, '***')
    // Long opaque runs are credential-shaped even without a label.
    .replace(/\b[A-Za-z0-9+/=_-]{24,}\b/g, '***')
    .slice(0, 800);
}

