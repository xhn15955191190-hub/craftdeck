import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { ContentError, CONTENT_USER_AGENT, hashContentFile, assertRegularDirectory } from './content/contentHttp.js';

// Keep this pin aligned with licenses/launcher/source-manifest.json. Updating
// the agent requires reviewing that exact build's source and license first.
export const AUTHLIB_INJECTOR_ARTIFACT = Object.freeze({
  version: '1.2.8', buildNumber: 56,
  url: 'https://authlib-injector.yushi.moe/artifact/56/authlib-injector-1.2.8.jar',
  sha256: '9c7f4343e6c82034958ffb48c14a2cb0c85928be7283103ce17da00c6d5a7b10'
});

/** Downloads the unmodified upstream agent only; never sends account credentials. */
export class AuthlibInjectorProvider {
  private operation?: Promise<string>;
  constructor(private readonly directory: string, private readonly fetcher: typeof fetch = fetch) {}
  getJar(): Promise<string> {
    if (this.operation) return this.operation;
    const operation = this.resolve().catch(error => {
      if (error instanceof ContentError) throw error;
      throw new ContentError('authlib_artifact_invalid', '验证代理缓存无法安全读取或写入。');
    }); this.operation = operation;
    void operation.finally(() => { if (this.operation === operation) this.operation = undefined; }).catch(() => {});
    return operation;
  }
  private async resolve(): Promise<string> {
    const artifact = AUTHLIB_INJECTOR_ARTIFACT;
    await ensureCacheDirectory(this.directory);
    const target = path.join(this.directory, `authlib-injector-${artifact.version}-${artifact.buildNumber}.jar`);
    if (await regularTargetExists(target) && await hashContentFile(target) === artifact.sha256) return target;
    const binary = await this.read(artifact.url, 16 * 1024 * 1024);
    if (createHash('sha256').update(binary).digest('hex') !== artifact.sha256) throw new ContentError('authlib_artifact_integrity', '验证代理文件校验失败。');
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await ensureCacheDirectory(this.directory);
      await regularTargetExists(target);
      await fs.writeFile(temporary, binary, { flag: 'wx' });
      await ensureCacheDirectory(this.directory);
      await regularTargetExists(target);
      await fs.rename(temporary, target);
    }
    finally { await fs.rm(temporary, { force: true }); }
    return target;
  }
  private async read(url: string, limit: number): Promise<Buffer> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000); timer.unref();
    try {
      const response = await this.fetcher(url, { redirect: 'error', signal: controller.signal, headers: { 'User-Agent': CONTENT_USER_AGENT } });
      if (!response.ok || !response.body) throw new ContentError('authlib_download_failed', '无法下载官方验证代理，请检查网络。');
      const chunks: Uint8Array[] = []; let size = 0;
      for await (const chunk of response.body) { size += chunk.byteLength; if (size > limit) throw new ContentError('authlib_artifact_oversized', '验证代理下载超出限制。'); chunks.push(chunk); }
      return Buffer.concat(chunks);
    } catch (error) {
      if (error instanceof ContentError) throw error;
      throw new ContentError('authlib_download_failed', '无法下载官方验证代理，请检查网络。');
    } finally { clearTimeout(timer); controller.abort(); }
  }
}

async function ensureCacheDirectory(directory: string): Promise<void> {
  try {
    if (!path.isAbsolute(directory) || /^[\\/]{2}/.test(directory)) throw new Error('invalid path');
    const absolute = path.resolve(directory);
    let current = path.parse(absolute).root;
    await assertRegularDirectory(current);
    // Validate each existing ancestor before creating any child, so a junction
    // cannot redirect even directory creation outside the intended cache.
    for (const segment of path.relative(current, absolute).split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      await fs.mkdir(current).catch(error => { if (error.code !== 'EEXIST') throw error; });
      await assertRegularDirectory(current);
    }
  } catch { throw new ContentError('authlib_directory_invalid', '验证代理缓存目录无效。'); }
}

async function regularTargetExists(target: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(target);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new ContentError('authlib_artifact_invalid', '验证代理缓存目标不是常规文件。');
    return true;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false;
    if (error instanceof ContentError) throw error;
    throw new ContentError('authlib_artifact_invalid', '验证代理缓存目标无法安全读取。');
  }
}
