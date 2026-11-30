import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createDownloadQueueItems } from './downloadPlanner.js';
import {
  repairRunIdentitySchema,
  type DownloadQueueSnapshot,
  type DownloadQueueStatus,
  type DownloadQueueTask,
  type RepairPlan,
  type RepairRunControlErrorCode,
  type RepairRunIdentity
} from './downloadSchemas.js';
import { validateSourceDownloadUrl } from './downloadSources.js';
import { verifyFileIntegrity } from './hashVerifier.js';
import { isPathInsideRoot } from './repairPlanner.js';
import {
  downloadToPartFile,
  promoteVerifiedPartFile,
  runWithConcurrency
} from './resumableHttpDownload.js';

export const DEFAULT_DOWNLOAD_CONCURRENCY = 8;

export type DownloadTransport = (options: {
  url: string;
  tempPath: string;
  signal: AbortSignal;
  onProgress: (downloadedBytes: number) => void;
  source: 'official' | 'bmclapi' | 'customMirror';
  expectedSize: number;
}) => Promise<void>;

export function isDownloadQueueActive(status: DownloadQueueStatus): boolean {
  return ['pending', 'downloading', 'verifying', 'paused'].includes(status);
}

export function getRepairRunControlError(
  snapshot: DownloadQueueSnapshot,
  runId: string,
  allowedStatuses: readonly DownloadQueueStatus[]
): RepairRunControlErrorCode | undefined {
  if (!runId.trim()) return 'invalid_run_id';
  if (!snapshot.run) return 'no_active_run';
  if (snapshot.run.runId !== runId) return 'stale_run';
  if (!allowedStatuses.includes(snapshot.status)) return 'invalid_state';
  return undefined;
}

export class DownloadManager extends EventEmitter {
  private snapshot: DownloadQueueSnapshot = emptySnapshot();
  private readonly minecraftRoot: string;
  private readonly transport: DownloadTransport;
  private readonly concurrency: number;
  private controller?: AbortController;
  private running?: Promise<DownloadQueueSnapshot>;
  private requestedStop?: 'pause' | 'cancel';

  constructor(options: {
    minecraftRoot: string;
    transport?: DownloadTransport;
    /** Bounded parallel downloads. Default 8; clamp to 1..64. */
    concurrency?: number;
  }) {
    super();
    this.minecraftRoot = path.resolve(options.minecraftRoot);
    this.transport = options.transport ?? defaultDownloadTransport;
    const raw = options.concurrency ?? DEFAULT_DOWNLOAD_CONCURRENCY;
    this.concurrency = Math.max(1, Math.min(64, Math.floor(Number.isFinite(raw) ? raw : DEFAULT_DOWNLOAD_CONCURRENCY)));
  }

  createQueue(plan: RepairPlan, identity: RepairRunIdentity): DownloadQueueSnapshot {
    if (this.running) throw new Error('下载队列正在运行。');
    const run = repairRunIdentitySchema.parse(identity);
    if (path.resolve(run.minecraftRoot) !== this.minecraftRoot
      || path.resolve(plan.minecraftRoot) !== this.minecraftRoot
      || run.versionId !== plan.versionId) {
      throw new Error('Repair 任务身份与修复计划不匹配。');
    }
    const tasks = createDownloadQueueItems(plan).map((item): DownloadQueueTask => {
      if (!isPathInsideRoot(this.minecraftRoot, item.targetPath)) {
        throw new Error('下载目标路径越界，不在 minecraftRoot 内。');
      }
      if (!item.url || !item.sha1 || item.size === undefined) {
        throw new Error('下载任务缺少 URL、SHA-1 或 size。');
      }
      validateSourceDownloadUrl(item.url, item.source);
      return { id: item.id, item: { ...item }, status: 'pending', downloadedBytes: 0 };
    });
    this.snapshot = {
      run,
      status: tasks.length ? 'pending' : 'idle',
      tasks,
      totalBytes: tasks.reduce((total, task) => total + (task.item.size ?? 0), 0),
      downloadedBytes: 0,
      logs: tasks.length
        ? [`已创建 ${tasks.length} 个下载任务（并发 ${this.concurrency}）。`]
        : ['没有可自动修复的项目。']
    };
    this.emitSnapshot();
    return this.getSnapshot();
  }

  startQueue(): Promise<DownloadQueueSnapshot> {
    if (this.running) return this.running;
    this.requestedStop = undefined;
    this.running = this.runQueue().finally(() => {
      this.running = undefined;
      this.controller = undefined;
    });
    return this.running;
  }

  pause(): DownloadQueueSnapshot {
    if (!this.running) return this.getSnapshot();
    this.requestedStop = 'pause';
    this.controller?.abort();
    return this.getSnapshot();
  }

  cancel(): DownloadQueueSnapshot {
    this.requestedStop = 'cancel';
    this.controller?.abort();
    if (!this.running) {
      this.snapshot.status = 'canceled';
      this.snapshot.finishedAt = new Date().toISOString();
      for (const task of this.snapshot.tasks) {
        if (task.status === 'pending') task.status = 'canceled';
      }
      this.emitSnapshot();
      // Pause retains .part files; cancel after settle must still clean them.
      void cleanupCompanionDownloadDirs(this.minecraftRoot).catch(() => undefined);
    }
    return this.getSnapshot();
  }

  retryFailed(identity: RepairRunIdentity): Promise<DownloadQueueSnapshot> {
    if (this.running) return this.running;
    const run = repairRunIdentitySchema.parse(identity);
    if (!this.snapshot.run
      || run.runId === this.snapshot.run.runId
      || run.versionId !== this.snapshot.run.versionId
      || path.resolve(run.minecraftRoot) !== this.minecraftRoot) {
      throw new Error('Retry 任务身份无效。');
    }
    this.snapshot.run = run;
    for (const task of this.snapshot.tasks) {
      if (task.status === 'failed') {
        task.status = 'pending';
        task.downloadedBytes = 0;
        task.error = undefined;
      }
    }
    this.snapshot.status = this.snapshot.tasks.some((task) => task.status === 'pending')
      ? 'pending'
      : this.snapshot.status;
    this.snapshot.finishedAt = undefined;
    this.snapshot.logs.push('用户确认重试失败任务。');
    this.emitSnapshot();
    return this.startQueue();
  }

  getSnapshot(): DownloadQueueSnapshot {
    return structuredClone(this.snapshot);
  }

  private async runQueue(): Promise<DownloadQueueSnapshot> {
    this.snapshot.startedAt = this.snapshot.startedAt ?? new Date().toISOString();
    this.controller = new AbortController();
    const pending = this.snapshot.tasks.filter((task) => task.status === 'pending');
    await runWithConcurrency(
      pending,
      this.concurrency,
      async (task) => {
        if (this.requestedStop) return;
        await this.runTask(task);
      },
      () => Boolean(this.requestedStop)
    );

    if (this.requestedStop === 'cancel') {
      this.snapshot.status = 'canceled';
      for (const task of this.snapshot.tasks) {
        if (task.status === 'pending' || task.status === 'downloading' || task.status === 'verifying') {
          task.status = 'canceled';
        }
      }
      this.snapshot.logs.push('下载队列已取消。');
    } else if (this.requestedStop === 'pause') {
      this.snapshot.status = 'paused';
      for (const task of this.snapshot.tasks) {
        if (task.status === 'downloading' || task.status === 'verifying') {
          task.status = 'pending';
        }
      }
      this.snapshot.logs.push('下载队列已暂停。');
    } else if (this.snapshot.tasks.some((task) => task.status === 'failed')) {
      this.snapshot.status = 'failed';
    } else {
      this.snapshot.status = this.snapshot.tasks.length ? 'completed' : 'idle';
    }
    this.snapshot.currentFile = undefined;
    this.snapshot.finishedAt = this.snapshot.status === 'paused' ? undefined : new Date().toISOString();
    this.recalculateProgress();
    this.emitSnapshot();
    // Keep .part files across pause so Range resume can continue; clean only on terminal states.
    if (this.snapshot.status !== 'paused') {
      await cleanupCompanionDownloadDirs(this.minecraftRoot).catch(() => undefined);
    }
    return this.getSnapshot();
  }

  private async runTask(task: DownloadQueueTask): Promise<void> {
    const item = task.item;
    const targetPath = path.resolve(item.targetPath);
    if (!isPathInsideRoot(this.minecraftRoot, targetPath)) {
      task.status = 'failed';
      task.error = '下载目标路径越界。';
      return;
    }
    try {
      await assertTargetParentInsideRoot(this.minecraftRoot, targetPath);
    } catch (error) {
      task.status = 'failed';
      task.error = error instanceof Error ? error.message : String(error);
      this.snapshot.logs.push(`${item.relativePath} 失败：${task.error}`);
      this.emitSnapshot();
      return;
    }
    if (await fileExists(targetPath)) {
      task.status = 'failed';
      task.error = '目标文件已存在，默认不覆盖。';
      this.snapshot.logs.push(`${item.relativePath} 已存在，未覆盖。`);
      this.emitSnapshot();
      return;
    }

    const stagingDir = path.join(path.dirname(targetPath), '.companion-download', path.basename(targetPath));
    const tempPath = path.join(stagingDir, 'download.part');
    const signal = this.controller?.signal ?? new AbortController().signal;
    try {
      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      await assertTargetParentInsideRoot(this.minecraftRoot, targetPath);
      await assertStagingAncestorsSafe(this.minecraftRoot, stagingDir);
      await fs.mkdir(stagingDir, { recursive: true });
      await assertResolvedPathInsideRoot(this.minecraftRoot, stagingDir);
      await assertPartPathSafeForResume(this.minecraftRoot, tempPath);
    } catch (error) {
      task.status = 'failed';
      task.error = error instanceof Error ? error.message : String(error);
      this.snapshot.logs.push(`${item.relativePath} 失败：${task.error}`);
      this.emitSnapshot();
      return;
    }

    // Stop requested while staging (concurrent task): never hand an already-aborted
    // signal to the transport — a transport that only listens for 'abort' would hang forever.
    if (this.requestedStop || signal.aborted) {
      task.status = this.requestedStop === 'pause' ? 'pending' : 'canceled';
      return;
    }

    task.status = 'downloading';
    task.downloadedBytes = 0;
    this.snapshot.status = 'downloading';
    this.snapshot.currentFile = item.relativePath;
    this.snapshot.logs.push(`开始下载 ${item.relativePath}`);
    this.emitSnapshot();

    try {
      await this.transport({
        url: item.url!,
        tempPath,
        signal,
        source: item.source,
        expectedSize: item.size!,
        onProgress: (downloadedBytes) => {
          task.downloadedBytes = Math.max(0, downloadedBytes);
          this.recalculateProgress();
          this.emitSnapshot();
        }
      });
      if (this.requestedStop) {
        task.status = this.requestedStop === 'pause' ? 'pending' : 'canceled';
        if (this.requestedStop === 'cancel') await fs.rm(tempPath, { force: true }).catch(() => undefined);
        return;
      }

      task.status = 'verifying';
      this.snapshot.status = 'verifying';
      this.emitSnapshot();
      const integrity = await verifyFileIntegrity(tempPath, { sha1: item.sha1!, size: item.size! });
      if (!integrity.ok) throw new Error(integrity.reason || '文件校验失败。');
      if (this.requestedStop) {
        task.status = this.requestedStop === 'pause' ? 'pending' : 'canceled';
        if (this.requestedStop === 'cancel') await fs.rm(tempPath, { force: true }).catch(() => undefined);
        return;
      }
      if (await fileExists(targetPath)) throw new Error('目标文件已存在，默认不覆盖。');
      await promoteVerifiedPartFile(tempPath, targetPath);
      task.status = 'completed';
      task.downloadedBytes = item.size ?? integrity.actualSize;
      this.snapshot.logs.push(`${item.relativePath} 下载并校验完成。`);
    } catch (error) {
      if (this.requestedStop) {
        task.status = this.requestedStop === 'pause' ? 'pending' : 'canceled';
        if (this.requestedStop === 'cancel') {
          await fs.rm(tempPath, { force: true }).catch(() => undefined);
        }
      } else {
        task.status = 'failed';
        task.error = error instanceof Error ? error.message : String(error);
        this.snapshot.logs.push(`${item.relativePath} 失败：${task.error}`);
        await fs.rm(tempPath, { force: true }).catch(() => undefined);
      }
    } finally {
      this.recalculateProgress();
      this.emitSnapshot();
    }
  }

  private recalculateProgress(): void {
    this.snapshot.downloadedBytes = this.snapshot.tasks.reduce((total, task) => total + task.downloadedBytes, 0);
  }

  private emitSnapshot(): void {
    this.emit('snapshot', this.getSnapshot());
  }
}

async function defaultDownloadTransport(options: Parameters<DownloadTransport>[0]): Promise<void> {
  const initialOrigin = validateSourceDownloadUrl(options.url, options.source).origin;
  await downloadToPartFile({
    url: options.url,
    partPath: options.tempPath,
    expectedSize: options.expectedSize,
    signal: options.signal,
    onProgress: options.onProgress,
    resolveUrl: (value) => {
      const redirected = validateSourceDownloadUrl(value, options.source);
      if (options.source === 'customMirror' && redirected.origin !== initialOrigin) {
        throw new Error('自定义镜像不允许重定向到其他来源。');
      }
      return redirected.toString();
    }
  });
}

async function fileExists(value: string): Promise<boolean> {
  try {
    return (await fs.stat(value)).isFile();
  } catch {
    return false;
  }
}

async function assertResolvedPathInsideRoot(root: string, absolutePath: string): Promise<void> {
  const canonicalRoot = await fs.realpath(root);
  const canonical = await fs.realpath(absolutePath);
  const relative = path.relative(canonicalRoot, canonical);
  if (relative && (relative.startsWith('..') || path.isAbsolute(relative))) {
    throw new Error('下载暂存目录的 real path 路径越界，拒绝跟随符号链接或 junction。');
  }
}

/**
 * Before mkdir, reject any existing ancestor under the staging path that is a
 * symlink/junction so recursive mkdir cannot escape root.
 */
async function assertStagingAncestorsSafe(root: string, stagingDir: string): Promise<void> {
  const canonicalRoot = await fs.realpath(root);
  let cursor = stagingDir;
  while (true) {
    try {
      const stat = await fs.lstat(cursor);
      if (stat.isSymbolicLink()) {
        throw new Error('下载暂存路径含符号链接或 junction，已拒绝。');
      }
      if (stat.isDirectory()) {
        const canonical = await fs.realpath(cursor);
        const relative = path.relative(canonicalRoot, canonical);
        if (relative && (relative.startsWith('..') || path.isAbsolute(relative))) {
          throw new Error('下载暂存路径越界，已拒绝。');
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    const relToRoot = path.relative(canonicalRoot, parent);
    if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) break;
    cursor = parent;
  }
}

async function assertPartPathSafeForResume(root: string, partPath: string): Promise<void> {
  try {
    const stat = await fs.lstat(partPath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1) {
      throw new Error('断点临时文件必须是未链接的普通文件。');
    }
    await assertResolvedPathInsideRoot(root, path.dirname(partPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

async function assertTargetParentInsideRoot(root: string, targetPath: string): Promise<void> {
  const canonicalRoot = await fs.realpath(root);
  let ancestor = path.dirname(targetPath);
  while (true) {
    try {
      const canonicalAncestor = await fs.realpath(ancestor);
      const relative = path.relative(canonicalRoot, canonicalAncestor);
      if (relative && (relative.startsWith('..') || path.isAbsolute(relative))) {
        throw new Error('目标父目录的 real path 路径越界，拒绝跟随符号链接或 junction。');
      }
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw new Error('无法确认下载目标父目录的 real path。');
      ancestor = parent;
    }
  }
}

function emptySnapshot(): DownloadQueueSnapshot {
  return { run: null, status: 'idle', tasks: [], totalBytes: 0, downloadedBytes: 0, logs: [] };
}

async function cleanupCompanionDownloadDirs(root: string): Promise<void> {
  const stack = [root];
  while (stack.length) {
    const current = stack.pop()!;
    let entries;
    try { entries = await fs.readdir(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(current, entry.name);
      if (entry.name === '.companion-download') {
        await fs.rm(full, { recursive: true, force: true }).catch(() => undefined);
      } else if (!entry.name.startsWith('.')) {
        stack.push(full);
      }
    }
  }
}
