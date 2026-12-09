import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ContentInstallPlan, ContentInstallRequest, ContentKind, ContentTaskSnapshot, ContentVersion, InstalledContent } from '../../desktop/launcherContentSchemas.js';

/**
 * Identity of one managed installation (review F3): provider + project +
 * kind, and for datapacks also the world — the same datapack may live in
 * several worlds at once and must never replace or remove another
 * world's copy.
 */
export function sameInstallScope(
  entry: { provider: string; projectId: string; kind: ContentKind; worldName?: string },
  provider: string,
  projectId: string,
  kind: ContentKind,
  worldName?: string
): boolean {
  if (entry.provider !== provider || entry.projectId !== projectId || entry.kind !== kind) return false;
  if (kind === 'datapack') return (entry.worldName ?? '') === (worldName?.trim() ?? '');
  return true;
}

/**
 * The environment an installation lives in (review round 3, F3
 * follow-up): dependencies only bind INSIDE one environment — same kind,
 * and for datapacks the same world. A dependency declared by a datapack
 * in world A must not block an install or removal in world B.
 */
export function sameEnvironment(
  entry: { kind: ContentKind; worldName?: string },
  kind: ContentKind,
  worldName?: string
): boolean {
  if (entry.kind !== kind) return false;
  if (kind === 'datapack') return (entry.worldName ?? '') === (worldName?.trim() ?? '');
  return true;
}
import { ContentProviderClient } from './contentProviders.js';
import { pickRecommendedContentVersion } from './contentVersionPicker.js';
import { assertRegularDirectory, ContentError, downloadContentFile, hashContentFile, resolveContentTarget } from './contentHttp.js';
import { findManualFile, stageLocalContentFile, type ContentManualDownload } from './contentManualFiles.js';
import { ContentTaskStore, contentInstallRequestSchema, restoreTaskSnapshot } from './contentTaskStore.js';

const installedSchema = z.array(z.object({ provider: z.enum(['modrinth', 'curseforge']), projectId: z.string(), versionId: z.string(),
  kind: z.enum(['mod', 'resourcepack', 'shader', 'datapack']), name: z.string(), version: z.string(), installedAt: z.string(), minecraftVersion: z.string(), loader: z.string(),
  worldName: z.string().optional(),
  dependencies: z.array(z.object({ projectId: z.string().optional(), versionId: z.string().optional(), type: z.enum(['required', 'optional', 'incompatible', 'embedded']) })).max(512).optional(),
  files: z.array(z.object({ path: z.string(), sha256: z.string().regex(/^[a-f\d]{64}$/i) })).max(300) })).max(5000);
const stateFile = '.companion-content-transaction.json';
const inventoryFile = '.companion-content.json';
const emptyState = (): ContentTaskSnapshot => ({ status: 'idle', completed: 0, total: 0, downloadedBytes: 0, message: '' });


function resolveManualDownloadWebsite(request: { provider: string; projectId: string; downloadPageUrl?: string }, version: { provider: string; projectId: string }): string {
  if (version.projectId === request.projectId && request.downloadPageUrl && /^https:\/\//i.test(request.downloadPageUrl)) {
    return request.downloadPageUrl;
  }
  if (version.provider === 'modrinth') return `https://modrinth.com/mod/${encodeURIComponent(version.projectId)}`;
  if (version.provider === 'curseforge') return `https://www.curseforge.com/projects/${encodeURIComponent(version.projectId)}`;
  return '';
}

export class ContentCoordinator {
  private snapshot = emptyState();
  private controller?: AbortController;
  private running?: Promise<void>;
  private mutating = false;
  private initialization?: Promise<void>;
  private request?: ContentInstallRequest;
  private readonly store: ContentTaskStore;
  constructor(readonly provider: ContentProviderClient, private readonly options: { stateDirectory: string; fetch?: typeof fetch; readContentMirrorUrl?: () => Promise<string | undefined> }) {
    this.store = new ContentTaskStore(options.stateDirectory);
  }
  initialize(): Promise<void> { return this.initialization ??= this.load(); }
  private async load() {
    try {
      const record = await this.store.load(); if (!record) return;
      if (record.mode !== 'content' || record.snapshot.operation !== 'install') throw new Error('wrong task');
      const request = contentInstallRequestSchema.parse(record.request);
      if (!path.isAbsolute(request.gameDir) || record.snapshot.gameDir !== request.gameDir) throw new Error('wrong target');
      this.request = request; this.snapshot = restoreTaskSnapshot(record);
    } catch {
      this.request = undefined; this.snapshot = { ...emptyState(), status: 'failed', errorCode: 'content_task_state_invalid', message: '上次资源任务记录无法安全读取，请重新核对目标实例。' };
    }
  }
  async retry(runId: string): Promise<ContentTaskSnapshot> {
    await this.initialize();
    if (!runId || this.snapshot.runId !== runId || !this.request) throw new ContentError('content_stale_run', '资源任务已变化，请刷新后重试。');
    if (!['failed', 'canceled'].includes(this.snapshot.status)) throw new ContentError('content_not_retryable', '该资源任务当前不能重试。');
    return this.start(this.request);
  }
  private async persist() { if (this.request && this.snapshot.runId) await this.store.save('content', this.snapshot, this.request); }

  getSnapshot(): ContentTaskSnapshot { return structuredClone(this.snapshot); }
  async whenSettled(): Promise<ContentTaskSnapshot> { await this.running; return this.getSnapshot(); }
  async cancel(runId: string): Promise<ContentTaskSnapshot> {
    await this.initialize();
    if (!runId || this.snapshot.runId !== runId) throw new ContentError('content_stale_run', '资源任务已变化，请刷新后重试。');
    this.controller?.abort(); if (this.running) this.snapshot.status = 'canceling';
    await this.running; return this.getSnapshot();
  }
  async installed(gameDir: string): Promise<InstalledContent[]> {
    const root = await assertRegularDirectory(gameDir);
    try { return installedSchema.parse(JSON.parse(await boundedFile(path.join(root, inventoryFile), 4 * 1024 * 1024))); }
    catch (error) { if (missing(error)) return []; throw new ContentError('content_inventory_invalid', '实例的资源管理记录无法读取，请先备份并检查该实例。'); }
  }

  async plan(request: ContentInstallRequest, signal?: AbortSignal): Promise<ContentInstallPlan> {
    await assertRegularDirectory(request.gameDir);
    const installed = await this.installed(request.gameDir);
    const plan: ContentInstallPlan = { request, versions: [], files: [], warnings: [], blocked: [], manualDownloads: [] as ContentManualDownload[] };
    // Datapacks live inside a world save, not the instance root, so the plan
    // must name an existing world folder before any file is mapped into it.
    let datapackFolder: string | undefined;
    if (request.kind === 'datapack') {
      const worldName = request.worldName?.trim() ?? '';
      if (!worldName || worldName === '.' || worldName === '..' || /[/\\:*?"<>|]/.test(worldName)) {
        plan.blocked.push('数据包需要先指定一个有效的存档文件夹名。');
      } else {
        const worldStat = await fs.stat(path.join(request.gameDir, 'saves', worldName)).catch(() => undefined);
        if (!worldStat?.isDirectory()) plan.blocked.push(`存档 ${worldName} 不存在，请先在游戏中创建该存档或确认文件夹名。`);
        else datapackFolder = `saves/${worldName}/datapacks`;
      }
    }
    const projects = new Map<string, string>(); const visiting = new Set<string>();
    const visit = async (projectId: string, versionId?: string) => {
      signal?.throwIfAborted();
      if (plan.versions.length >= 128) throw new ContentError('content_dependencies_excessive', '资源依赖数量超过检查上限。');
      const version = versionId
        ? await this.provider.version(request.provider, projectId, versionId, signal)
        : pickRecommendedContentVersion(
            await this.provider.versions({
              provider: request.provider,
              projectId,
              kind: request.kind,
              minecraftVersion: request.minecraftVersion,
              loader: request.kind === 'mod' ? request.loader : undefined
            }, signal),
            {
              kind: request.kind,
              minecraftVersion: request.minecraftVersion,
              loader: request.kind === 'mod' ? request.loader : undefined
            }
          )?.version;
      if (!version) { plan.blocked.push(`没有找到依赖 ${projectId} 的兼容版本。`); return; }
      const existing = projects.get(version.projectId);
      if (existing && existing !== version.id) { plan.blocked.push(`项目 ${version.projectId} 存在互不一致的必需版本。`); return; }
      if (existing || visiting.has(version.id)) return;
      const versionMatchesMc = version.minecraftVersions.length === 0 || version.minecraftVersions.includes(request.minecraftVersion);
      const loaderMatches = request.kind !== 'mod' || version.loaders.includes(request.loader);
      if (!loaderMatches) {
        plan.blocked.push(`${version.name} 未声明支持当前加载器 ${request.loader}。`); return;
      }
      if (!versionMatchesMc) {
        if (request.kind === 'shader' || request.kind === 'resourcepack') {
          plan.warnings.push(`${version.name} 未显式标注 ${request.minecraftVersion}，但光影/材质包通常可跨版本使用。`);
        } else {
          plan.blocked.push(`${version.name} 未声明支持当前游戏版本 ${request.minecraftVersion}。`); return;
        }
      }
      projects.set(version.projectId, version.id); visiting.add(version.id); plan.versions.push(version);
      for (const dependency of version.dependencies) {
        if (dependency.type === 'required') {
          if (!dependency.projectId && !dependency.versionId) { plan.blocked.push(`${version.name} 存在无法自动解析的外部依赖。`); continue; }
          // Resolve the dependency's true identity and kind BEFORE
          // deciding how to place it (review round 5, R5-1): a
          // versionId-only declaration resolves through its version
          // record; the declared projectId must agree with it; and the
          // project kind must be known. An unknown kind is a hard block,
          // never a silent fallback to the request's kind — a datapack
          // dependency planned as a resourcepack lands in the wrong
          // folder with no error anywhere.
          let resolvedProjectId = dependency.projectId ?? '';
          if (dependency.versionId && (request.provider === 'modrinth' || resolvedProjectId)) {
            const depVersion = await this.provider.version(request.provider, resolvedProjectId, dependency.versionId, signal)
              .catch((error: unknown) => { if (signal?.aborted) throw error; return undefined; });
            if (!depVersion) { plan.blocked.push(`${version.name} 的依赖版本无法解析，已停止以避免装错类型。`); continue; }
            resolvedProjectId = depVersion.projectId;
          }
          if (!resolvedProjectId) { plan.blocked.push(`${version.name} 的依赖身份无法确认，已停止以避免装错类型。`); continue; }
          let dependencyKind: ContentKind | undefined;
          try { dependencyKind = await this.provider.projectKind(request.provider, resolvedProjectId, signal); }
          catch (error) { if (signal?.aborted) throw error; dependencyKind = undefined; }
          if (!dependencyKind) { plan.blocked.push(`${version.name} 的依赖 ${resolvedProjectId} 类型无法确认，已停止以避免装错目录。`); continue; }
          if (dependencyKind === 'modpack') { plan.blocked.push(`${version.name} 依赖整合包 ${resolvedProjectId}，不能作为普通资源自动安装。`); continue; }
          if (dependencyKind !== request.kind) {
            // Cross-kind required dependency (R4-2): this installer
            // only places files of the request kind, so it cannot fetch
            // a different kind into the right folder. It counts as
            // satisfied only by an existing install of that project and
            // kind in the instance; otherwise block explicitly.
            const satisfied = installed.some(entry => entry.provider === request.provider && entry.projectId === resolvedProjectId
              && entry.kind === dependencyKind && (!dependency.versionId || entry.versionId === dependency.versionId));
            if (!satisfied) plan.blocked.push(`${version.name} 依赖另一类型的资源 ${resolvedProjectId}，请先在对应分类中单独安装它，再重试本次安装。`);
            continue;
          }
          await visit(resolvedProjectId, dependency.versionId);
        } else if (dependency.type === 'optional') plan.warnings.push(`${version.name} 有可选依赖 ${dependency.projectId ?? dependency.versionId ?? ''}，本次不会自动安装。`);
      }
      visiting.delete(version.id);
    };
    await visit(request.projectId, request.versionId);
    const resulting = plan.versions.map(version => ({ id: version.id, projectId: version.projectId, name: version.name, dependencies: version.dependencies,
      kind: request.kind as ContentKind, worldName: request.worldName }));
    for (const existing of installed.filter(item => item.provider === request.provider
      && !plan.versions.some(version => sameInstallScope(item, request.provider, version.projectId, request.kind, request.worldName)))) {
      const dependencies = existing.dependencies ?? (await this.provider.version(existing.provider, existing.projectId, existing.versionId, signal)).dependencies;
      resulting.push({ id: existing.versionId, projectId: existing.projectId, name: existing.name, dependencies, kind: existing.kind, worldName: existing.worldName });
    }
    for (const entry of resulting) {
      for (const dependency of entry.dependencies) {
        // A dependency binds inside its own environment for same-kind
        // targets; a cross-kind target counts instance-wide (R4-2).
        const matches = resulting.some(other => other !== entry && (!dependency.projectId || other.projectId === dependency.projectId)
          && (!dependency.versionId || other.id === dependency.versionId) && Boolean(dependency.projectId || dependency.versionId)
          && (other.kind !== entry.kind || sameEnvironment(other, entry.kind, entry.worldName)));
        if (dependency.type === 'required' && !matches) plan.blocked.push(`${entry.name} 的必需依赖在本次变更后无法满足。`);
        if (dependency.type === 'incompatible' && matches) plan.blocked.push(`${entry.name} 声明与变更后的资源集合不兼容。`);
      }
    }
    if (request.adoptFileName || request.adoptVersionId) {
      // Adopt-and-replace (review round 3, R3-3): a one-click update of an
      // UNMANAGED jar is only allowed when the on-disk file is proven to be
      // exactly the identified old version of this project (SHA512 match
      // against that version's published files). Anything else blocks, so
      // an update can never silently leave both versions enabled.
      if (request.kind !== 'mod' || !request.adoptFileName || !request.adoptVersionId) {
        plan.blocked.push('收编更新参数不完整，已停止以避免新旧版本并存。');
      } else {
        const adopt = await this.resolveAdoptFile(request, signal).catch(() => undefined);
        if (!adopt) plan.blocked.push('无法确认要更新的旧文件身份（文件缺失或哈希与已识别版本不一致），已停止更新以避免新旧版本并存。');
      }
    }
    for (const version of plan.versions) {
      const file = version.files.find(item => item.primary) ?? version.files[0];
      if (!file) { plan.blocked.push(`${version.name} 没有可安装文件。`); continue; }
      const suffix = request.kind === 'mod' ? '.jar' : '.zip';
      if (!file.name.toLowerCase().endsWith(suffix)) { plan.blocked.push(`${version.name} 的主文件格式不适合当前资源类型。`); continue; }
      const folder = request.kind === 'datapack' ? datapackFolder : { mod: 'mods', resourcepack: 'resourcepacks', shader: 'shaderpacks' }[request.kind];
      if (!folder) continue;
      const relativePath = `${folder}/${file.name}`;
      if (plan.files.some(item => item.relativePath.toLowerCase() === relativePath.toLowerCase())) {
        plan.blocked.push('多个资源使用同一个文件名，请分别核对所选版本。'); continue;
      }
      plan.files.push({ version, file, relativePath });
      if (!file.url) {
        const manual = findManualFile(request.manualFiles, file.name);
        if (!manual) {
          plan.manualDownloads.push({
            fileName: file.name,
            relativePath,
            versionId: version.id,
            projectId: version.projectId,
            versionName: version.name,
            website: resolveManualDownloadWebsite(request, version),
            hashes: file.hashes,
            size: file.size
          });
        }
      }
    }
    return plan;
  }

  async start(request: ContentInstallRequest): Promise<ContentTaskSnapshot> {
    await this.initialize(); request = contentInstallRequestSchema.parse(request);
    if (this.mutating || ['running', 'canceling'].includes(this.snapshot.status)) throw new ContentError('content_busy', '已有资源任务正在进行，请等待完成或取消。');
    this.mutating = true;
    let root: string;
    try { root = await assertRegularDirectory(request.gameDir); await assertContentReady(root); } catch (error) { this.mutating = false; throw error; }
    const runId = randomUUID();
    try { await this.store.acquire(runId); } catch (error) { this.mutating = false; throw error; }
    const controller = new AbortController(); this.controller = controller;
    this.snapshot = { runId, operation: 'install', status: 'running', message: '正在核对资源与依赖', completed: 0, total: 0, downloadedBytes: 0, gameDir: root };
    this.request = { ...request, gameDir: root };
    this.running = (async () => { await this.persist(); controller.signal.throwIfAborted(); await this.install(this.request!, runId, controller.signal); })().catch(error => {
      this.snapshot.status = controller.signal.aborted ? 'canceled' : 'failed';
      this.snapshot.errorCode = error instanceof ContentError ? error.code : 'content_install_failed';
      this.snapshot.message = error instanceof ContentError ? error.message : controller.signal.aborted ? '资源任务已取消。' : '资源安装未完成，请重试或查看诊断。';
    }).finally(async () => {
      try { await this.persist(); } catch { this.snapshot.status = 'failed'; this.snapshot.errorCode = 'content_task_state_invalid'; this.snapshot.message = '资源任务记录未能保存，请核对实例后再继续。'; }
      await this.store.release(runId).catch(() => {});
      this.running = undefined; this.controller = undefined; this.mutating = false;
    });
    return this.getSnapshot();
  }

  /**
   * Resolve and identity-proof the unmanaged file an update wants to
   * adopt (R3-3): it must sit directly in mods/, and its SHA512 must match
   * a published file of the identified old version of the same project.
   */
  private async resolveAdoptFile(request: ContentInstallRequest, signal?: AbortSignal): Promise<{ diskPath: string; relativePath: string; wasDisabled: boolean; sha512: string }> {
    const fileName = request.adoptFileName!;
    if (fileName.includes('/') || fileName.includes('\\') || fileName === '.' || fileName === '..'
      || !(fileName.toLowerCase().endsWith('.jar') || fileName.toLowerCase().endsWith('.jar.disabled'))) {
      throw new ContentError('content_adopt_invalid', '要更新的旧文件名不合法。');
    }
    const diskPath = path.join(request.gameDir, 'mods', fileName);
    const stat = await fs.stat(diskPath).catch(() => undefined);
    if (!stat?.isFile()) throw new ContentError('content_adopt_missing', '要更新的旧文件已不存在。');
    const sha512 = await hashContentFile(diskPath, 'sha512');
    const oldVersion = await this.provider.version(request.provider, request.projectId, request.adoptVersionId!, signal);
    if (!oldVersion.files.some(file => file.hashes.sha512?.toLowerCase() === sha512)) {
      throw new ContentError('content_adopt_mismatch', '旧文件哈希与已识别版本不一致。');
    }
    return { diskPath, relativePath: `mods/${fileName}`, wasDisabled: fileName.toLowerCase().endsWith('.disabled'), sha512 };
  }

  private async install(request: ContentInstallRequest, runId: string, signal: AbortSignal) {
    const plan = await this.plan(request, signal);
    if (plan.blocked.length) throw new ContentError('content_plan_blocked', plan.blocked.join('\n'));
    if (plan.manualDownloads.length) {
      this.snapshot.manualDownloads = plan.manualDownloads;
      throw new ContentError(
        'content_manual_file_required',
        '以下资源禁止第三方下载，请打开下载页获取文件后选中本地文件再安装：\n'
          + plan.manualDownloads.map(item => `- ${item.versionName}（${item.fileName}） ${item.website || ''}`).join('\n')
      );
    }
    this.snapshot.total = plan.files.length;
    const stage = path.join(request.gameDir, '.companion-content-staging', runId);
    await fs.mkdir(stage, { recursive: true }); await assertRegularDirectory(stage);
    const adopt = request.adoptFileName ? await this.resolveAdoptFile(request, signal) : undefined;
    const previous = await this.installed(request.gameDir);
    const next = previous.filter(item => !plan.versions.some(version => sameInstallScope(item, request.provider, version.projectId, request.kind, request.worldName)));
    const promotions: Array<{ staged: string; target: string; relativePath: string; version: ContentVersion; sha256: string }> = [];
    for (const item of plan.files) {
      signal.throwIfAborted(); this.snapshot.message = `正在下载 ${item.version.name}`;
      const staged = await resolveContentTarget(stage, item.relativePath, true);
      if (!item.file.url) {
        const manual = findManualFile(request.manualFiles, item.file.name);
        if (!manual) {
          throw new ContentError('content_manual_file_required', `作者未开放第三方下载，请先手动下载「${item.file.name}」后再继续安装。`);
        }
        this.snapshot.message = `正在核对手动文件 ${item.version.name}`;
        await stageLocalContentFile({ file: item.file, localPath: manual.localPath, target: staged, signal });
      } else {
        const customMirrorUrl = await this.options.readContentMirrorUrl?.().catch(() => undefined);
        await downloadContentFile({ file: item.file, target: staged, fetcher: this.options.fetch, signal,
          cacheDir: path.join(this.options.stateDirectory, 'content-cache'),
          customMirrorUrl,
          onBytes: bytes => { this.snapshot.downloadedBytes += bytes; } });
      }
      const old = previous.find(entry => sameInstallScope(entry, request.provider, item.version.projectId, request.kind, request.worldName));
      // A disabled mod remains disabled after updating it — managed record
      // or adopted unmanaged file alike (R3-3).
      const oldPaths = old ? await Promise.all(old.files.map(file => existingManagedPath(request.gameDir, file.path))) : [];
      const wasDisabled = request.kind === 'mod' && (oldPaths.some(file => file?.endsWith('.disabled'))
        || (adopt !== undefined && item.version.projectId === request.projectId && adopt.wasDisabled));
      const relativePath = `${item.relativePath}${wasDisabled ? '.disabled' : ''}`;
      const target = await resolveContentTarget(request.gameDir, relativePath, true);
      promotions.push({ staged, target, relativePath, version: item.version, sha256: await hashContentFile(staged) });
      this.snapshot.completed++;
      await this.persist();
    }
    signal.throwIfAborted();
    const backup = path.join(request.gameDir, '.companion-content-backups', runId); await fs.mkdir(backup, { recursive: true });
    const moved: Array<{ from: string; to: string }> = []; const added: string[] = [];
    // One deduped move plan for every file this transaction replaces
    // (review round 4, R4-1): a managed record and an adopted unmanaged
    // file can name the SAME on-disk jar (the update UI passes adopt
    // parameters for managed mods too). Each distinct source is verified
    // once and moved once, and ALL sources are verified before the
    // first rename, so overlap can no longer fail the commit halfway.
    type PlannedMove = { from: string; backupRelative: string; verify: () => Promise<boolean>; mismatch: string };
    const plannedMoves: PlannedMove[] = [];
    const seenSources = new Set<string>();
    const sourceKey = (file: string) => path.resolve(file).toLowerCase();
    for (const item of previous.filter(entry => !next.includes(entry))) {
      for (const file of item.files) {
        const original = await existingManagedPath(request.gameDir, file.path);
        if (!original || seenSources.has(sourceKey(original))) continue;
        seenSources.add(sourceKey(original));
        plannedMoves.push({ from: original, backupRelative: path.relative(request.gameDir, original).replaceAll('\\', '/'),
          verify: async () => await hashContentFile(original) === file.sha256,
          mismatch: '已管理资源被手动修改，为避免覆盖，本次更新已停止。' });
      }
    }
    if (adopt && !seenSources.has(sourceKey(adopt.diskPath))) {
      seenSources.add(sourceKey(adopt.diskPath));
      plannedMoves.push({ from: adopt.diskPath, backupRelative: adopt.relativePath,
        verify: async () => await hashContentFile(adopt.diskPath, 'sha512') === adopt.sha512,
        mismatch: '要更新的旧文件已被修改，为避免覆盖，本次更新已停止。' });
    }
    await writeJson(path.join(request.gameDir, stateFile), { runId, status: 'committing', startedAt: new Date().toISOString() });
    try {
      for (const move of plannedMoves) {
        if (!await move.verify()) throw new ContentError('content_local_changes', move.mismatch);
      }
      for (const move of plannedMoves) {
        const destination = await resolveContentTarget(backup, move.backupRelative, true);
        await fs.rename(move.from, destination); moved.push({ from: move.from, to: destination });
      }
      for (const promotion of promotions) {
        if (await exists(promotion.target)) {
          const existingHash = await hashContentFile(promotion.target).catch(() => '');
          if (existingHash && existingHash === promotion.sha256) {
            await fs.rm(promotion.staged, { force: true }).catch(() => undefined);
          } else {
            throw new ContentError('content_file_conflict', '实例中已存在同名的非本次管理文件，请先核对，不会自动覆盖。');
          }
        } else {
          await fs.rename(promotion.staged, promotion.target);
          added.push(promotion.target);
        }
        next.push({ provider: request.provider, projectId: promotion.version.projectId, versionId: promotion.version.id, kind: request.kind,
          name: promotion.version.name, version: promotion.version.version, installedAt: new Date().toISOString(), minecraftVersion: request.minecraftVersion,
          loader: request.loader, dependencies: promotion.version.dependencies, files: [{ path: promotion.relativePath, sha256: promotion.sha256 }],
          ...(request.kind === 'datapack' && request.worldName ? { worldName: request.worldName.trim() } : {}) });
      }
      await writeJson(path.join(request.gameDir, inventoryFile), next);
      await writeJson(path.join(request.gameDir, stateFile), { runId, status: 'ready' });
    } catch (error) {
      // Roll back only the paths this operation actually promoted or
      // backed up. When the rollback restores every path and the
      // previous inventory, the instance is exactly as before, so record
      // a clean state: a fully reverted failure must not wedge later
      // operations behind the incomplete-transaction gate (R4-1). Only
      // a rollback that itself failed leaves requiresReview behind.
      let restored = true;
      for (const file of added.reverse()) await fs.rename(file, path.join(stage, `${randomUUID()}.rollback`)).then(() => {}, () => { restored = false; });
      for (const item of moved.reverse()) await fs.rename(item.to, item.from).then(() => {}, () => { restored = false; });
      await writeJson(path.join(request.gameDir, inventoryFile), previous).catch(() => { restored = false; });
      await writeJson(path.join(request.gameDir, stateFile), restored ? { runId, status: 'ready' } : { runId, status: 'failed', requiresReview: true }).catch(() => {});
      throw error;
    }
    this.snapshot.status = 'ready'; this.snapshot.message = '资源与必需依赖已安装，原文件备份已保留。';
  }

  async updates(gameDir: string): Promise<Array<{ installed: InstalledContent; available: ContentVersion }>> {
    const updates: Array<{ installed: InstalledContent; available: ContentVersion }> = [];
    for (const installed of await this.installed(gameDir)) {
      const available = (await this.provider.versions({ provider: installed.provider, projectId: installed.projectId, kind: installed.kind,
        minecraftVersion: installed.minecraftVersion, loader: installed.kind === 'mod' ? installed.loader as 'forge' | 'fabric' | 'quilt' | 'vanilla' | 'neoforge' : undefined }))[0];
      if (available && available.id !== installed.versionId) updates.push({ installed, available });
    }
    return updates;
  }

  async remove(gameDir: string, provider: string, projectId: string, scope: { kind?: ContentKind; worldName?: string } = {}): Promise<InstalledContent[]> {
    await this.initialize();
    if (this.mutating || ['running', 'canceling'].includes(this.snapshot.status)) throw new ContentError('content_busy', '资源任务进行中，暂时不能移除。');
    this.mutating = true;
    const runId = randomUUID();
    try {
      await this.store.acquire(runId);
      try { return await this.removeInternal(gameDir, provider, projectId, scope); }
      finally { await this.store.release(runId).catch(() => {}); }
    }
    finally { this.mutating = false; }
  }
  private async removeInternal(gameDir: string, provider: string, projectId: string, scope: { kind?: ContentKind; worldName?: string }): Promise<InstalledContent[]> {
    const root = await assertRegularDirectory(gameDir); const inventory = await this.installed(root);
    const matches = inventory.filter(item => item.provider === provider && item.projectId === projectId
      && (scope.kind === undefined || item.kind === scope.kind)
      && (scope.worldName === undefined || item.worldName === scope.worldName));
    if (matches.length > 1) throw new ContentError('content_ambiguous', '该资源在多个位置有安装记录，请指定要移除的那一个。');
    const entry = matches[0];
    if (!entry) throw new ContentError('content_not_installed', '该资源不在当前管理记录中。');
    for (const other of inventory.filter(item => item !== entry && item.provider === entry.provider)) {
      const dependencies = other.dependencies ?? (await this.provider.version(other.provider, other.projectId, other.versionId)).dependencies;
      for (const dependency of dependencies) {
        if (dependency.type !== 'required') continue;
        if (!(dependency.projectId === entry.projectId || dependency.versionId === entry.versionId)) continue;
        // Removal only endangers this dependent when nothing else can
        // satisfy it: another record inside the dependent's own
        // environment, or (for a cross-kind target) anywhere in the
        // instance (review round 4, R4-2 — the F3 world isolation must
        // not silently drop cross-kind or cross-world protection).
        const satisfiedElsewhere = inventory.some(candidate => candidate !== entry && candidate.provider === entry.provider
          && (!dependency.projectId || candidate.projectId === dependency.projectId)
          && (!dependency.versionId || candidate.versionId === dependency.versionId)
          && (candidate.kind !== other.kind || sameEnvironment(candidate, other.kind, other.worldName)));
        if (!satisfiedElsewhere) throw new ContentError('content_still_required', `${other.name} 仍依赖此资源，请先处理依赖它的项目。`);
      }
    }
    if (inventory.some(item => item !== entry && item.files.some(file => entry.files.some(other => other.path === file.path)))) throw new ContentError('content_shared_file', '该文件仍被其他资源记录引用。');
    const backup = path.join(root, '.companion-content-backups', `removed-${randomUUID()}`); await fs.mkdir(backup, { recursive: true });
    for (const file of entry.files) {
      const actual = await existingManagedPath(root, file.path); if (!actual) continue;
      if (await hashContentFile(actual) !== file.sha256) throw new ContentError('content_local_changes', '该文件已被手动修改，请先备份后再处理。');
    }
    const moved: Array<{ from: string; to: string }> = [];
    await writeJson(path.join(root, stateFile), { status: 'removing', projectId });
    try {
      for (const file of entry.files) {
        const actual = await existingManagedPath(root, file.path); if (!actual) continue;
        const target = await resolveContentTarget(backup, path.relative(root, actual).replaceAll('\\', '/'), true);
        await fs.rename(actual, target); moved.push({ from: actual, to: target });
      }
      const next = inventory.filter(item => item !== entry); await writeJson(path.join(root, inventoryFile), next);
      await writeJson(path.join(root, stateFile), { status: 'ready' }); return next;
    } catch (error) {
      let restored = true;
      for (const item of moved.reverse()) await fs.rename(item.to, item.from).then(() => {}, () => { restored = false; });
      await writeJson(path.join(root, inventoryFile), inventory).catch(() => { restored = false; });
      await writeJson(path.join(root, stateFile), restored ? { status: 'ready' } : { status: 'failed', requiresReview: true }).catch(() => {}); throw error;
    }
  }
}

export async function assertContentReady(gameDir: string): Promise<void> {
  try { const record = JSON.parse(await boundedFile(path.join(gameDir, stateFile), 65536));
    if (record.status !== 'ready') throw new ContentError('content_instance_incomplete', '该实例的资源事务尚未完成，请先恢复安装或检查诊断。');
  } catch (error) { if (!missing(error)) throw error; }
}
async function existingManagedPath(root: string, relative: string): Promise<string | undefined> {
  const target = await resolveContentTarget(root, relative);
  const alternate = /\.jar(?:\.disabled)?$/i.test(relative)
    ? await resolveContentTarget(root, relative.endsWith('.disabled') ? relative.slice(0, -9) : `${relative}.disabled`) : undefined;
  const [targetExists, alternateExists] = await Promise.all([exists(target), alternate ? exists(alternate) : false]);
  if (targetExists && alternateExists) throw new ContentError('content_duplicate_enabled_state', '同一已管理模组同时存在启用和禁用文件，请先核对并只保留一份。');
  return targetExists ? target : alternateExists ? alternate : undefined;
}
async function boundedFile(file: string, limit: number): Promise<string> { const stat = await fs.lstat(file); if (!stat.isFile() || stat.isSymbolicLink() || stat.size > limit) throw new ContentError('content_metadata_invalid', '资源管理记录无效。'); return fs.readFile(file, 'utf8'); }
async function exists(file: string): Promise<boolean> { try { await fs.access(file); return true; } catch (error) { if (missing(error)) return false; throw error; } }
function missing(error: unknown): boolean { return !!error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'; }
export async function writeJson(file: string, value: unknown): Promise<void> { await fs.mkdir(path.dirname(file), { recursive: true }); const temp = `${file}.${randomUUID()}.tmp`; try { await fs.writeFile(temp, JSON.stringify(value, null, 2), { flag: 'wx' }); await fs.rename(temp, file); } finally { await fs.rm(temp, { force: true }); } }
