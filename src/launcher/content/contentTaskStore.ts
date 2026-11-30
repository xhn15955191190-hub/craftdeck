import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ContentTaskSnapshot } from '../../desktop/launcherContentSchemas.js';
import { assertRegularDirectory, ContentError } from './contentHttp.js';

export const contentInstallRequestSchema = z.object({
  gameDir: z.string().min(1).max(2048), provider: z.enum(['modrinth', 'curseforge']),
  projectId: z.string().min(1).max(160), versionId: z.string().min(1).max(160),
  minecraftVersion: z.string().min(1).max(80), loader: z.enum(['forge', 'fabric', 'quilt', 'vanilla', 'neoforge']),
  kind: z.enum(['mod', 'resourcepack', 'shader', 'datapack']),
  worldName: z.string().min(1).max(120).optional(),
  adoptFileName: z.string().min(1).max(255).optional(),
  adoptVersionId: z.string().min(1).max(160).optional(),
  downloadPageUrl: z.string().max(2000).optional(),
  manualFiles: z.array(z.object({
    fileName: z.string().min(1).max(255),
    localPath: z.string().min(1).max(2048)
  }).strict()).max(64).optional()
}).strict();
const snapshotSchema = z.object({
  runId: z.string().uuid(), operation: z.enum(['install', 'pack']),
  status: z.enum(['running', 'canceling', 'canceled', 'failed', 'ready']), message: z.string().max(4096),
  completed: z.number().int().nonnegative(), total: z.number().int().nonnegative(), downloadedBytes: z.number().nonnegative(),
  errorCode: z.string().max(160).optional(), gameDir: z.string().max(2048).optional(),
  manualDownloads: z.array(z.object({
    fileName: z.string(), relativePath: z.string(), versionId: z.string(), projectId: z.string(),
    versionName: z.string(), website: z.string(), size: z.number().optional(),
    hashes: z.object({ sha1: z.string().optional(), sha512: z.string().optional(), md5: z.string().optional() })
  }).strict()).max(128).optional()
}).strict();
const recordSchema = z.object({ schemaVersion: z.literal(1), ownerPid: z.number().int().positive(),
  mode: z.enum(['content', 'pack-local', 'pack-remote']), snapshot: snapshotSchema, request: z.unknown() }).strict();
export type ContentTaskMode = z.infer<typeof recordSchema>['mode'];
export type StoredContentTask = z.infer<typeof recordSchema>;

/** One private last-task checkpoint; no automatic replay or credential fields. */
export class ContentTaskStore {
  private writes: Promise<void> = Promise.resolve();
  constructor(private readonly directory: string) {}
  async acquire(runId: string): Promise<void> {
    await this.ensureDirectory();
    const file = path.join(this.directory, 'active-task.lock');
    const create = () => fs.writeFile(file, JSON.stringify({ runId, ownerPid: process.pid }), { flag: 'wx' });
    try { await create(); return; } catch (error) { if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'EEXIST') throw error; }
    const owner = await this.readOwner(file);
    if (ownerIsAlive(owner.ownerPid)) throw new ContentError('content_busy', '资源任务所属进程仍在运行，请在原窗口处理。');
    // Serialize stale-lock takeover as well: two restarted processes must not
    // both remove the other's newly acquired ownership record. A crash during
    // this tiny recovery section leaves a fail-closed guard for manual review.
    const guard = path.join(this.directory, 'stale-task-recovery.lock');
    try { await fs.writeFile(guard, runId, { flag: 'wx' }); }
    catch { throw new ContentError('content_busy', '资源任务占用记录正在恢复或需要检查，请稍后重试。'); }
    try {
      const latestOwner = await this.readOwner(file);
      if (ownerIsAlive(latestOwner.ownerPid)) throw new ContentError('content_busy', '资源任务所属进程仍在运行，请在原窗口处理。');
      await fs.rm(file);
      try { await create(); } catch { throw new ContentError('content_busy', '已有资源任务正在进行，请等待完成或取消。'); }
    } finally { await fs.rm(guard, { force: true }); }
  }
  async release(runId: string): Promise<void> {
    const file = path.join(this.directory, 'active-task.lock');
    try { const owner = await this.readOwner(file); if (owner.runId === runId && owner.ownerPid === process.pid) await fs.rm(file); }
    catch (error) { if (!missing(error)) throw error; }
  }
  private async readOwner(file: string) {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw new ContentError('content_task_state_invalid', '资源任务占用记录无效。');
    try { return z.object({ runId: z.string().uuid(), ownerPid: z.number().int().positive() }).strict().parse(JSON.parse(await fs.readFile(file, 'utf8'))); }
    catch { throw new ContentError('content_task_state_invalid', '资源任务占用记录无效。'); }
  }
  async load(): Promise<StoredContentTask | undefined> {
    await this.ensureDirectory();
    const file = path.join(this.directory, 'latest-task.json');
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536) throw new Error('unsafe state');
      return recordSchema.parse(JSON.parse(await fs.readFile(file, 'utf8')));
    } catch (error) {
      if (missing(error)) return undefined;
      throw new ContentError('content_task_state_invalid', '上次资源任务记录无法安全读取，请重新核对目标实例。');
    }
  }
  save(mode: ContentTaskMode, snapshot: ContentTaskSnapshot, request: unknown): Promise<void> {
    const record = recordSchema.parse({ schemaVersion: 1, ownerPid: process.pid, mode,
      snapshot: { ...snapshot, message: snapshot.message.slice(0, 4096) }, request });
    const body = JSON.stringify(record);
    if (Buffer.byteLength(body) > 65536) throw new ContentError('content_task_state_invalid', '资源任务记录超出限制。');
    const write = this.writes.catch(() => {}).then(async () => {
      await this.ensureDirectory();
      const file = path.join(this.directory, 'latest-task.json');
      try { const stat = await fs.lstat(file); if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('unsafe state'); }
      catch (error) { if (!missing(error)) throw new ContentError('content_task_state_invalid', '资源任务记录不是常规文件。'); }
      const temporary = `${file}.${randomUUID()}.tmp`;
      try { await fs.writeFile(temporary, body, { flag: 'wx' }); await fs.rename(temporary, file); }
      finally { await fs.rm(temporary, { force: true }); }
    });
    this.writes = write;
    return write;
  }
  private async ensureDirectory() {
    try {
      if (!path.isAbsolute(this.directory) || /^[\\/]{2}/.test(this.directory)) throw new Error('unsafe directory');
      const absolute = path.resolve(this.directory); let current = path.parse(absolute).root;
      await assertRegularDirectory(current);
      for (const segment of path.relative(current, absolute).split(path.sep).filter(Boolean)) {
        current = path.join(current, segment);
        await fs.mkdir(current).catch(error => { if (error.code !== 'EEXIST') throw error; });
        await assertRegularDirectory(current);
      }
    } catch { throw new ContentError('content_task_state_invalid', '资源任务记录目录无法安全使用。'); }
  }
}

export function restoreTaskSnapshot(record: StoredContentTask): ContentTaskSnapshot {
  const snapshot = structuredClone(record.snapshot);
  if (['running', 'canceling'].includes(snapshot.status)) {
    if (ownerIsAlive(record.ownerPid)) {
      snapshot.errorCode = 'content_task_external_active';
      snapshot.message = '上次资源任务所属进程仍在运行，请在原任务窗口完成任务或关闭该窗口；确认它不再运行后，重启当前应用以重新读取状态。';
    } else {
      snapshot.status = 'failed'; snapshot.errorCode = 'content_task_interrupted';
      snapshot.message = '上次资源任务已中断，暂存与备份已保留；核对实例后可明确重试，未自动继续。';
    }
  }
  return snapshot;
}
function ownerIsAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return !(error && typeof error === 'object' && 'code' in error && error.code === 'ESRCH'); }
}
function missing(error: unknown): boolean { return !!error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'; }
