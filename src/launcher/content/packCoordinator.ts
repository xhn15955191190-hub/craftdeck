import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ContentTaskSnapshot, PackImportRequest } from '../../desktop/launcherContentSchemas.js';
import type { RemotePackRequest } from '../../desktop/fullLauncherApi.js';
import type { GameInstallationProvenance } from '../../desktop/gameInstallationSchemas.js';
import type { GameInstallationService } from '../installation/gameInstallationService.js';
import { ContentProviderClient } from './contentProviders.js';
import { assertRegularDirectory, ContentError, downloadContentFile, hashContentFile, resolveContentTarget, storeInContentCache } from './contentHttp.js';
import { assertLocalContentFile, findManualFile, stageLocalContentFile } from './contentManualFiles.js';
import { openPackArchive } from './packArchive.js';
import { writeJson } from './contentCoordinator.js';
import { ContentTaskStore, restoreTaskSnapshot } from './contentTaskStore.js';
import { parseLauncherInstanceId } from '../launcherInstanceSchemas.js';
import { runWithConcurrency } from '../resumableHttpDownload.js';
import { prefetchMcef } from './mcefPrefetch.js';

const PACK_METADATA_CONCURRENCY = 12;
const PACK_DOWNLOAD_CONCURRENCY = 16;

function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '';
  if (bytesPerSec >= 1024 * 1024) return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
  return `${Math.max(1, Math.round(bytesPerSec / 1024))} KB/s`;
}

export const packImportRequestSchema = z.object({ archivePath: z.string().min(1).max(2048), minecraftRoot: z.string().min(1).max(2048),
  instanceId: z.string().min(1).max(200), javaPath: z.string().min(1).max(2048).optional(), includeOptional: z.boolean().default(false),
  manualFiles: z.array(z.object({ fileName: z.string().min(1).max(255), localPath: z.string().min(1).max(2048) }).strict()).max(128).optional()
}).strict();
export const remotePackRequestSchema = packImportRequestSchema.omit({ archivePath: true }).extend({
  provider: z.enum(['modrinth', 'curseforge']), projectId: z.string().min(1).max(160), versionId: z.string().min(1).max(160)
}).strict();

export class PackCoordinator {
  private snapshot: ContentTaskSnapshot = { status: 'idle', message: '', completed: 0, total: 0, downloadedBytes: 0 };
  private running?: Promise<void>;
  private starting = false;
  private controller?: AbortController;
  private installationRunId?: string;
  private initialization?: Promise<void>;
  private request?: PackImportRequest | RemotePackRequest;
  private mode?: 'pack-local' | 'pack-remote';
  private readonly store: ContentTaskStore;
  constructor(private readonly installer: GameInstallationService, private readonly provider: ContentProviderClient,
    private readonly options: { fetch?: typeof fetch; stateDirectory: string; readContentMirrorUrl?: () => Promise<string | undefined> }) { this.store = new ContentTaskStore(options.stateDirectory); }
  initialize(): Promise<void> { return this.initialization ??= this.load(); }
  private async load() {
    try {
      const record = await this.store.load(); if (!record) return;
      if (!['pack-local', 'pack-remote'].includes(record.mode) || record.snapshot.operation !== 'pack') throw new Error('wrong task');
      const request = record.mode === 'pack-local' ? packImportRequestSchema.parse(record.request) : remotePackRequestSchema.parse(record.request);
      parseLauncherInstanceId(request.instanceId);
      if (!path.isAbsolute(request.minecraftRoot) || ('archivePath' in request && !path.isAbsolute(request.archivePath))
        || (record.snapshot.gameDir && record.snapshot.gameDir !== path.join(path.resolve(request.minecraftRoot), 'versions', request.instanceId))) throw new Error('wrong target');
      this.request = request; this.mode = record.mode as 'pack-local' | 'pack-remote'; this.snapshot = restoreTaskSnapshot(record);
      // A recovered task has no executing failure handler. Showing its intended
      // destination here must not create that directory or imply it is ready.
      this.snapshot.gameDir ??= path.join(path.resolve(request.minecraftRoot), 'versions', request.instanceId);
    } catch {
      this.request = undefined; this.mode = undefined;
      this.snapshot = { status: 'failed', completed: 0, total: 0, downloadedBytes: 0, errorCode: 'content_task_state_invalid', message: '上次整合包任务记录无法安全读取，请重新核对目标实例。' };
    }
  }
  async retry(runId: string): Promise<ContentTaskSnapshot> {
    await this.initialize();
    if (!runId || this.snapshot.runId !== runId || !this.request) throw new ContentError('content_stale_run', '整合包任务已变化，请刷新后重试。');
    if (!['failed', 'canceled'].includes(this.snapshot.status)) throw new ContentError('content_not_retryable', '该整合包任务当前不能重试。');
    const target = path.join(path.resolve(this.request.minecraftRoot), 'versions', this.request.instanceId);
    try { await fs.lstat(target); throw new ContentError('pack_retry_requires_review', '上次任务已创建实例，暂存与备份已保留。请检查该实例，或选择新的实例名称重新导入。'); }
    catch (error) { if (!isMissing(error)) throw error; }
    return this.mode === 'pack-remote' ? this.startRemote(this.request as RemotePackRequest) : this.start(this.request as PackImportRequest);
  }
  getSnapshot() { return structuredClone(this.snapshot); }
  async whenSettled() { await this.running; return this.getSnapshot(); }
  async cancel(runId: string) {
    await this.initialize();
    if (runId !== this.snapshot.runId) throw new ContentError('content_stale_run', '整合包任务已变化，请刷新。');
    this.controller?.abort();
    if (this.installationRunId) await this.installer.cancel(this.installationRunId).catch(() => {});
    await this.running; return this.getSnapshot();
  }
  async start(input: PackImportRequest) {
    const request = packImportRequestSchema.parse(input);
    return this.begin(signal => this.install(request, signal), 'pack-local', request);
  }
  async startRemote(input: RemotePackRequest) {
    const request = remotePackRequestSchema.parse(input);
    return this.begin(async signal => {
      if (await this.provider.projectKind(request.provider, request.projectId, signal) !== 'modpack') {
        throw new ContentError('pack_project_required', '请选择整合包项目。');
      }
      const version = await this.provider.version(request.provider, request.projectId, request.versionId, signal);
      const file = version.files.find(item => item.primary) ?? version.files[0];
      if (!file || !/\.(mrpack|zip)$/i.test(file.name)) throw new ContentError('pack_format_unsupported', '整合包版本没有可导入的 ZIP 或 MRPACK 文件。');
      if (!file.url) throw new ContentError('pack_distribution_disabled', '作者未开放该整合包的第三方下载。');
      const directory = path.join(this.options.stateDirectory, 'archives'); await fs.mkdir(directory, { recursive: true });
      await assertRegularDirectory(directory);
      const ext = file.name.toLowerCase().endsWith('.mrpack') ? '.mrpack' : '.zip';
      const archivePath = await resolveContentTarget(directory, `${this.snapshot.runId}${ext}`, true);
      const contentCacheDir = path.join(this.options.stateDirectory, 'content-cache');
      const reusedBytes = await tryReuseExistingPackArchive(directory, file, archivePath, contentCacheDir, signal);
      if (reusedBytes !== null) {
        this.snapshot.downloadedBytes += reusedBytes;
        this.snapshot.message = '已复用本地缓存的整合包文件';
      } else {
        const customMirrorUrl = await this.options.readContentMirrorUrl?.().catch(() => undefined);
        const totalSizeMb = file.size ? (file.size / (1024 * 1024)).toFixed(1) : undefined;
        const startedAt = Date.now();
        let archiveBytes = 0;
        let lastUiUpdate = 0;
        this.snapshot.message = totalSizeMb ? `正在下载整合包清单 (0.0 / ${totalSizeMb} MB)` : '正在下载整合包清单';
        await downloadContentFile({
          file,
          target: archivePath,
          fetcher: this.options.fetch,
          signal,
          cacheDir: contentCacheDir,
          customMirrorUrl,
          onBytes: bytes => {
            archiveBytes += bytes;
            this.snapshot.downloadedBytes += bytes;
            const now = Date.now();
            if (now - lastUiUpdate >= 250) {
              lastUiUpdate = now;
              const elapsedSec = Math.max(0.25, (now - startedAt) / 1000);
              const speed = formatSpeed(archiveBytes / elapsedSec);
              const doneMb = (archiveBytes / (1024 * 1024)).toFixed(1);
              this.snapshot.message = totalSizeMb
                ? `正在下载整合包清单 (${doneMb} / ${totalSizeMb} MB${speed ? ` · ${speed}` : ''})`
                : `正在下载整合包清单 (${doneMb} MB${speed ? ` · ${speed}` : ''})`;
            }
          }
        });
      }
      await this.install({ ...request, archivePath }, signal, { type: request.provider, projectId: request.projectId, versionId: request.versionId });
    }, 'pack-remote', request);
  }
  private async begin(operation: (signal: AbortSignal) => Promise<void>, mode: 'pack-local' | 'pack-remote', request: PackImportRequest | RemotePackRequest) {
    await this.initialize();
    if (this.starting || this.running || ['running', 'canceling'].includes(this.snapshot.status)) throw new ContentError('content_busy', '已有整合包正在安装。');
    this.starting = true;
    const runId = randomUUID();
    try { await this.store.acquire(runId); } catch (error) { this.starting = false; throw error; }
    const controller = new AbortController();
    this.mode = mode; this.request = request;
    this.controller = controller; this.snapshot = { runId, operation: 'pack', status: 'running', message: '正在检查整合包清单', completed: 0, total: 0, downloadedBytes: 0 };
    this.running = (async () => { await this.persist(); controller.signal.throwIfAborted(); await operation(controller.signal); })().catch(async error => {
      this.snapshot.status = controller.signal.aborted ? 'canceled' : 'failed';
      this.snapshot.errorCode = error instanceof ContentError ? error.code : 'pack_install_failed';
      this.snapshot.message = error instanceof ContentError ? error.message : controller.signal.aborted ? '整合包安装已取消。' : '整合包安装未完成，已保留安装记录，请检查诊断。';
      if (this.snapshot.gameDir) await writeJson(path.join(this.snapshot.gameDir, '.companion-content-transaction.json'), { runId, status: this.snapshot.status }).catch(() => {});
      await this.persist().catch(() => {});
    }).finally(async () => {
      try { await this.persist(); } catch { this.snapshot.status = 'failed'; this.snapshot.errorCode = 'content_task_state_invalid'; this.snapshot.message = '整合包任务记录未能保存，请核对实例后再继续。'; }
      await this.store.release(runId).catch(() => {});
      this.running = undefined; this.controller = undefined; this.installationRunId = undefined;
    });
    this.starting = false; return this.getSnapshot();
  }
  private async install(request: z.infer<typeof packImportRequestSchema>, signal: AbortSignal, provenance?: GameInstallationProvenance) {
    const archiveSha256 = await hashContentFile(request.archivePath);
    const pack = await openPackArchive(request.archivePath);
    try {
      const downloads = pack.downloads.filter(file => !file.optional || request.includeOptional);
      // Resolve the whole declared CurseForge file set in parallel (8x) before installing a game.
      // A denied essential file cannot leave a supposedly complete modpack.
      const curseRefs = pack.curseFiles.filter(file => !file.optional || request.includeOptional);
      const pendingManual: import("./contentManualFiles.js").ContentManualDownload[] = [];
      if (curseRefs.length > 0) {
        const resolvedCurse = new Array<(typeof downloads)[number] | undefined>(curseRefs.length);
        const resolvedManual = new Array<import("./contentManualFiles.js").ContentManualDownload | undefined>(curseRefs.length);
        const metaAbort = new AbortController();
        const metaSignal = AbortSignal.any([signal, metaAbort.signal]);
        let resolvedCount = 0;
        let metaError: unknown;
        await runWithConcurrency(
          curseRefs,
          PACK_METADATA_CONCURRENCY,
          async (reference, idx) => {
            try {
              metaSignal.throwIfAborted();
              const version = await this.provider.version('curseforge', reference.projectId, reference.fileId, metaSignal);
              const file = version.files.find(item => item.primary) ?? version.files[0]!;
              let folder = 'mods';
              if (!file.name.toLowerCase().endsWith('.jar')) {
                const kind = await this.provider.projectKind('curseforge', reference.projectId, metaSignal);
                if (!file.name.toLowerCase().endsWith('.zip') || !['resourcepack', 'shader'].includes(kind)) {
                  throw new ContentError('pack_resource_type_unsupported', `${version.name} 的文件类型暂时无法自动放入正确目录。`);
                }
                folder = kind === 'resourcepack' ? 'resourcepacks' : 'shaderpacks';
              }
              const relativePath = `${folder}/${file.name}`;
              resolvedCurse[idx] = { path: relativePath, file, optional: reference.optional };
              if (!file.url) {
                const manual = findManualFile(request.manualFiles, file.name);
                if (!manual) {
                  const website = `https://www.curseforge.com/projects/${encodeURIComponent(version.projectId)}`;
                  resolvedManual[idx] = {
                    fileName: file.name,
                    relativePath,
                    versionId: version.id,
                    projectId: version.projectId,
                    versionName: version.name,
                    website,
                    hashes: file.hashes,
                    size: file.size
                  };
                }
              }
              resolvedCount += 1;
              this.snapshot.message = `正在解析整合包清单 (${resolvedCount}/${curseRefs.length})`;
            } catch (error) {
              if (!metaError) {
                metaError = error;
                metaAbort.abort();
              }
            }
          },
          () => metaSignal.aborted
        );
        if (metaError) throw metaError;
        signal.throwIfAborted();
        for (const item of resolvedCurse) if (item) downloads.push(item);
        for (const item of resolvedManual) if (item) pendingManual.push(item);
      }
      if (pendingManual.length) {
        this.snapshot.manualDownloads = pendingManual;
        throw new ContentError(
          'pack_manual_files_required',
          '整合包内有禁止第三方下载的模组。请按下列下载页获取文件，选中后再继续安装：\n'
            + pendingManual.map(item => '· ' + item.versionName + '（' + item.fileName + '） ' + item.website).join('\n')
        );
      }
      const targets = new Set<string>();
      for (const file of downloads) {
        if (targets.has(file.path.toLowerCase())) throw new ContentError('pack_duplicate_file', '整合包清单包含重复下载目标。');
        targets.add(file.path.toLowerCase());
      }
      signal.throwIfAborted();
      // Validate every user-supplied manual jar (hash/size/ZIP) before creating a game instance.
      for (const item of downloads) {
        if (item.file.url) continue;
        const manual = findManualFile(request.manualFiles, item.file.name);
        if (!manual) throw new ContentError('pack_manual_files_required', `缺少手动下载文件：${item.file.name}`);
        this.snapshot.message = `正在预核对手动文件 ${item.file.name}`;
        await this.persist();
        await assertLocalContentFile({ file: item.file, localPath: manual.localPath, signal });
      }
      this.snapshot.message = '正在安装整合包所需的游戏与加载器'; await this.persist();
      const installation = await this.installer.start({ minecraftRoot: request.minecraftRoot, instanceId: request.instanceId,
        minecraftVersion: pack.inspection.minecraftVersion, loader: pack.inspection.loader, loaderVersion: pack.inspection.loaderVersion,
        javaPath: request.javaPath }, provenance ?? { type: 'local-import', versionId: pack.inspection.version });
      this.installationRunId = installation.runId;
      if (signal.aborted) { await this.installer.cancel(installation.runId); signal.throwIfAborted(); }
      const completed = await this.installer.whenSettled(installation.runId);
      if (completed.status !== 'ready') throw new ContentError('pack_game_installation_failed', `游戏依赖未完成：${completed.message}`);
      const gameDir = await assertRegularDirectory(completed.gameDir); this.snapshot.gameDir = gameDir;
      await writeJson(path.join(gameDir, '.companion-content-transaction.json'), { runId: this.snapshot.runId, status: 'installing_pack' });
      await this.persist();
      signal.throwIfAborted();
      const staging = path.join(gameDir, '.companion-pack-staging', this.snapshot.runId!); await fs.mkdir(staging, { recursive: true });
      const finalFiles = new Map<string, string>(); this.snapshot.total = downloads.length + pack.overrides.length;

      // Parallel bounded worker pool (16x) with multi-segment Range on large files,
      // verified local SHA-1 content cache, live MB/s readout, and serialized throttled persistence.
      const contentCacheDir = path.join(this.options.stateDirectory, 'content-cache');
      const customMirrorUrl = await this.options.readContentMirrorUrl?.().catch(() => undefined);
      const dlAbort = new AbortController();
      const dlSignal = AbortSignal.any([signal, dlAbort.signal]);
      let firstDownloadError: unknown;
      let persistChain: Promise<void> = Promise.resolve();
      let lastPersistedAt = 0;
      const dlStartedAt = Date.now();
      let dlBytes = 0;
      const schedulePersist = (force = false) => {
        const now = Date.now();
        if (!force && now - lastPersistedAt < 500) return;
        lastPersistedAt = now;
        persistChain = persistChain.then(() => this.persist().catch(() => undefined));
      };
      const formatPackMsg = (fileName: string) => {
        const elapsedSec = Math.max(0.25, (Date.now() - dlStartedAt) / 1000);
        const speed = dlBytes > 0 ? formatSpeed(dlBytes / elapsedSec) : '';
        return speed
          ? `正在下载模组 (${this.snapshot.completed}/${downloads.length} · ${speed}) · ${fileName}`
          : `正在下载模组 (${this.snapshot.completed}/${downloads.length}) · ${fileName}`;
      };

      // Pre-create staging parent folders sequentially to avoid concurrent mkdir/assert races.
      const resolvedTargets = new Array<string>(downloads.length);
      for (let i = 0; i < downloads.length; i += 1) {
        resolvedTargets[i] = await resolveContentTarget(staging, downloads[i]!.path, true);
      }

      await runWithConcurrency(
        downloads,
        PACK_DOWNLOAD_CONCURRENCY,
        async (item, idx) => {
          try {
            dlSignal.throwIfAborted();
            const target = resolvedTargets[idx]!;
            this.snapshot.message = formatPackMsg(item.file.name);
            if (!item.file.url) {
              const manual = findManualFile(request.manualFiles, item.file.name);
              if (!manual) throw new ContentError('pack_manual_files_required', `缺少手动下载文件：${item.file.name}`);
              await stageLocalContentFile({ file: item.file, localPath: manual.localPath, target, signal: dlSignal });
            } else {
              let lastError: unknown;
              for (const url of [item.file.url, ...(item.fallbackUrls ?? [])]) {
                try {
                  await downloadContentFile({
                    file: { ...item.file, url },
                    target,
                    fetcher: this.options.fetch,
                    signal: dlSignal,
                    trustedOrigins: item.trustedOrigins,
                    cacheDir: contentCacheDir,
                    customMirrorUrl,
                    onBytes: bytes => {
                      dlBytes += bytes;
                      this.snapshot.downloadedBytes += bytes;
                    }
                  });
                  lastError = undefined;
                  break;
                } catch (error) {
                  lastError = error;
                  if (dlSignal.aborted) throw error;
                  if (item.trustedOrigins?.length && error instanceof ContentError && (error.code === 'content_provider_unavailable' || error.code === 'content_url_untrusted' || error.code === 'content_download_timeout')) {
                    throw new ContentError('pack_file_api_unreachable', 'HMCL 整合包在线文件源无法访问，请检查 fileApi 地址与网络后重试。');
                  }
                }
              }
              if (lastError) throw lastError;
            }
            finalFiles.set(item.path.toLowerCase(), item.path);
            this.snapshot.completed += 1;
            this.snapshot.message = formatPackMsg(item.file.name);
            schedulePersist(false);
          } catch (error) {
            if (!firstDownloadError) {
              firstDownloadError = error;
              dlAbort.abort();
            }
          }
        },
        () => dlSignal.aborted
      );
      schedulePersist(true);
      await persistChain;
      if (firstDownloadError) throw firstDownloadError;
      signal.throwIfAborted();
      for (const item of pack.overrides) {
        signal.throwIfAborted(); this.snapshot.message = `正在展开 ${item.path}`;
        const output = await resolveContentTarget(staging, item.path, true);
        const temporary = `${output}.override-${randomUUID()}`; const handle = await fs.open(temporary, 'wx'); let size = 0;
        try {
          await item.entry.getData(new WritableStream<Uint8Array>({ async write(chunk) {
            size += chunk.byteLength;
            if (size > item.entry.uncompressedSize || size > 2 * 1024 ** 3) throw new ContentError('pack_expansion_excessive', '整合包解压大小与清单不一致。');
            let offset = 0; while (offset < chunk.byteLength) { const result = await handle.write(chunk, offset, chunk.byteLength - offset); offset += result.bytesWritten; }
          } }), { useWebWorkers: false, signal, checkSignature: true, checkOverlappingEntry: true });
          if (size !== item.entry.uncompressedSize) throw new ContentError('pack_integrity_failed', '整合包内文件大小校验失败。');
        } finally { await handle.close(); }
        await fs.rename(temporary, output); finalFiles.set(item.path.toLowerCase(), item.path); this.snapshot.completed++;
      }
      signal.throwIfAborted(); this.snapshot.message = '正在提交整合包文件'; await this.persist();
      await assertPackModJarsAreZip(staging, finalFiles.values());
      if (await hashContentFile(request.archivePath) !== archiveSha256) throw new ContentError('pack_archive_changed', '安装期间整合包文件发生变化，未提交内容。');
      const files: Array<{ path: string; sha256: string }> = [];
      const promoted: Array<{ source: string; target: string }> = [];
      try {
      for (const relative of finalFiles.values()) {
        const from = await resolveContentTarget(staging, relative); const target = await resolveContentTarget(gameDir, relative, true);
        try { await fs.lstat(target); throw new ContentError('pack_file_conflict', '整合包文件与新实例的安装器文件冲突。'); }
        catch (error) { if (!isMissing(error)) throw error; }
        const sha256 = await hashContentFile(from); await fs.rename(from, target); promoted.push({ source: from, target }); files.push({ path: relative, sha256 });
      }
      await writeJson(path.join(gameDir, '.companion-pack.json'), { schemaVersion: 1, ...pack.inspection,
        archiveSha256, files, installedAt: new Date().toISOString() });
      await writeJson(path.join(gameDir, '.companion-content-transaction.json'), { runId: this.snapshot.runId, status: 'ready' });
      } catch (error) {
        for (const item of promoted.reverse()) await fs.rename(item.target, item.source).catch(() => {});
        await fs.rename(path.join(gameDir, '.companion-pack.json'), path.join(staging, 'pack-record.rollback.json')).catch(() => {});
        throw error;
      }
      await pruneIncompleteMcefCache(gameDir);
      // Persist a committed ready checkpoint on disk WITHOUT flipping live
      // this.snapshot.status to 'ready' while MCEF prefetch is still running;
      // otherwise UI polling can stop prematurely and leave hidden busy locks.
      if (this.snapshot.runId && this.request && this.mode) {
        await this.store.save(
          this.mode,
          {
            ...this.snapshot,
            status: 'ready',
            message: '整合包、游戏与加载器已安装完成；MCEF 运行时预取尚未确认完成，首次启动请保持联网。'
          },
          this.request
        );
      }
      const runtime = await prefetchMcef({ gameDir, files: files.map(file => file.path), signal, fetch: this.options.fetch, javaPath: completed.javaPath,
        onProgress: (message, bytes) => { this.snapshot.message = message; this.snapshot.downloadedBytes += bytes;
          if (this.snapshot.total === this.snapshot.completed) this.snapshot.total++; } });
      this.snapshot.completed = this.snapshot.total;
      this.snapshot.status = 'ready'; this.snapshot.message = runtime.warning ?? (runtime.status === 'absent'
        ? '整合包、游戏与加载器已安装完成。' : '整合包、游戏与加载器已安装完成，MCEF 运行时已校验就绪。'); await this.persist();
    } finally { await pack.close(); }
  }
  private async persist() { if (this.snapshot.runId && this.request && this.mode) await this.store.save(this.mode, this.snapshot, this.request); }
}
function isMissing(error: unknown) { return !!error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'; }

/**
 * MCEF (Chromium) extracts its runtime libraries into mods/mcef-libraries
 * on first launch and treats an existing folder as already installed.
 * Packs exported before that cache became export-excluded (or built by
 * other tools) can carry a partial copy — data files without any DLL —
 * which makes MCEF crash on the missing d3dcompiler_47.dll (resume9
 * acceptance). A folder with no libcef.dll anywhere under it is such a
 * partial cache: remove it so MCEF fetches a complete one on first
 * launch. Never throws; a cleanup failure leaves today's behavior.
 * Returns true when a partial cache was removed.
 */


export async function pruneIncompleteMcefCache(gameDir: string): Promise<boolean> {
  const cacheDir = path.join(gameDir, 'mods', 'mcef-libraries');
  try {
    const names = await fs.readdir(cacheDir, { recursive: true });
    if (names.some(name => path.basename(name).toLowerCase() === 'libcef.dll')) return false;
    await fs.rm(cacheDir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

export async function assertPackModJarsAreZip(staging: string, relatives: Iterable<string>): Promise<void> {
  for (const relative of relatives) {
    const normalized = relative.replace(/\\/g, "/");
    if (!/^mods\/[^/]+\.jar$/i.test(normalized)) continue;
    const filePath = await resolveContentTarget(staging, relative);
    const handle = await fs.open(filePath, "r");
    try {
      const header = Buffer.alloc(4);
      const { bytesRead } = await handle.read(header, 0, 4, 0);
      const isZip = bytesRead >= 4
        && header[0] === 0x50
        && header[1] === 0x4b
        && (
          (header[2] === 0x03 && header[3] === 0x04)
          || (header[2] === 0x05 && header[3] === 0x06)
          || (header[2] === 0x07 && header[3] === 0x08)
        );
      if (!isZip) {
        const name = path.posix.basename(normalized);
        throw new ContentError(
          "pack_mod_jar_invalid",
          `整合包中的 mods/${name} 不是有效的 JAR（ZIP）文件，已停止导入。`
        );
      }
    } finally {
      await handle.close();
    }
  }
}

async function tryReuseExistingPackArchive(
  archivesDir: string,
  file: { name: string; size?: number; hashes: { sha1?: string; sha512?: string; md5?: string } },
  targetPath: string,
  contentCacheDir: string,
  signal: AbortSignal
): Promise<number | null> {
  const expectedSha1 = typeof file.hashes.sha1 === 'string' && /^[a-f\d]{40}$/i.test(file.hashes.sha1)
    ? file.hashes.sha1.toLowerCase()
    : undefined;
  const expectedSha512 = typeof file.hashes.sha512 === 'string' && /^[a-f\d]{128}$/i.test(file.hashes.sha512)
    ? file.hashes.sha512.toLowerCase()
    : undefined;
  if (!expectedSha1 && !expectedSha512) return null;

  let entries: string[];
  try {
    entries = await fs.readdir(archivesDir);
  } catch {
    return null;
  }
  const targetResolved = path.resolve(targetPath).toLowerCase();
  for (const name of entries) {
    signal.throwIfAborted();
    if (!/\.(mrpack|zip)$/i.test(name)) continue;
    const candidate = path.join(archivesDir, name);
    if (path.resolve(candidate).toLowerCase() === targetResolved) continue;
    try {
      const stat = await fs.lstat(candidate);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1) continue;
      if (file.size !== undefined && stat.size !== file.size) continue;
      if (expectedSha1) {
        if ((await hashContentFile(candidate, 'sha1')) !== expectedSha1) continue;
      }
      if (expectedSha512) {
        if ((await hashContentFile(candidate, 'sha512')) !== expectedSha512) continue;
      }
      await fs.copyFile(candidate, targetPath);
      if (expectedSha1) {
        await storeInContentCache(contentCacheDir, expectedSha1, targetPath);
      }
      return stat.size;
    } catch {
      continue;
    }
  }
  return null;
}
