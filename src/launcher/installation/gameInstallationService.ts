import { createHash, randomUUID } from 'node:crypto';
import { lstat, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  gameInstallationRequestSchema, gameInstallationProvenanceSchema, gameInstallationSnapshotSchema, gameInstallationRecordSchema,
  type GameInstallationRequest, type GameInstallationSnapshot, type GameInstallationProvenance, type GameInstallationStep,
  type GameInstallationLoader, type GameVersionCatalog, type LoaderVersionCatalog
} from '../../desktop/gameInstallationSchemas.js';
import { atomicJson, exists, GameInstallationError, hasCode, inside, installationError, localAbsolute, mergeNewFiles, readBoundedJson, redactDiagnosticText, safeDirectory, sourcesUnavailableError, validateOutputTree } from './installationFiles.js';
import { XmclInstallationEngine, installationStepLabels, listLoaderVersions, listMinecraftVersions, type GameInstallationEngine, type InstallationEngineContext, type InstallationFetch } from './xmclInstallationEngine.js';
import { InstallationSources, type SourceEvent } from './installationSources.js';
import { SOURCE_EVENT_NOTICES, sourceEventNotice, sourceEventNoticeKey } from './sourceEventNotices.js';
import { type DownloadSourceMode, type PreferredSource } from './downloadSourcePolicy.js';

export { GameInstallationError } from './installationFiles.js';
export { listLoaderVersions, listMinecraftVersions } from './xmclInstallationEngine.js';
export const INSTALLATION_RECORD_NAME = '.companion-installation.json';
const activeStatuses = new Set<GameInstallationSnapshot['status']>(['queued', 'running', 'canceling']);
const resumableStatuses = new Set<GameInstallationSnapshot['status']>(['canceled', 'interrupted', 'failed', 'needs_java']);
const stepIds: GameInstallationStep['id'][] = ['java', 'minecraft', 'loader', 'dependencies', 'natives', 'commit'];
type Run = { snapshot: GameInstallationSnapshot; controller: AbortController; operation?: Promise<GameInstallationSnapshot>; save: Promise<void>; lastSaved: number; committed?: boolean; lingeringWriters?: Promise<void>; stagingGeneration?: number; /** Set when load() rewrote an orphaned active run as interrupted — resume must not reuse that process's staging. */ requiresFreshStaging?: boolean };

/** Keep the real failure diagnosable without leaking it into the UI-facing
 * snapshot: the snapshot deliberately carries only a fixed message, so the
 * underlying error (name + redacted message) is written next to the retained
 * staging tree for support/acceptance inspection. */
export { redactDiagnosticText } from './installationFiles.js';

export function safeErrorName(error: unknown): string {
  const name = error instanceof Error ? error.name : 'UnknownError';
  return /^[\w.$-]{1,60}$/.test(name) ? name : 'Error';
}

/** A single-writer coordinator. Installers only write a private staging tree; the new instance is published last. */
export class GameInstallationService {
  private readonly runs = new Map<string, Run>();
  private readonly engine: GameInstallationEngine;
  private readonly stateDirectory: string;
  private latestRunId?: string;
  private activeRunId?: string;
  private initialization?: Promise<void>;
  private starting = false;
  private preferredSourceCache?: { value: PreferredSource; at: number };
  private preferredSourceInFlight?: Promise<PreferredSource>;
  private catalogCache?: { value: GameVersionCatalog; at: number };
  private catalogInFlight?: Promise<GameVersionCatalog>;
  private readonly loaderCache = new Map<string, { value: LoaderVersionCatalog; at: number }>();
  private readonly loaderInFlight = new Map<string, Promise<LoaderVersionCatalog>>();
  constructor(private readonly options: { stateDirectory: string; engine?: GameInstallationEngine; fetch?: InstallationFetch; readDownloadSourceMode?: () => Promise<DownloadSourceMode>; readAllowTemurinGithubProxies?: () => Promise<boolean>; resolvePreferredSource?: () => Promise<PreferredSource>; lingerWritersTimeoutMs?: number }) {
    this.stateDirectory = localAbsolute(options.stateDirectory);
    this.engine = options.engine ?? new XmclInstallationEngine(options.fetch);
  }
  initialize(): Promise<void> { return this.initialization ??= this.load(); }
  private async load(): Promise<void> {
    await safeDirectory(this.stateDirectory, true);
    await safeDirectory(path.join(this.stateDirectory, 'locks'), true);
    const files = await readdir(this.stateDirectory);
    if (files.length > 1024) throw installationError('resource_limit', '安装记录数量超过上限，请整理记录目录。');
    for (const file of files.filter((name) => /^[0-9a-f-]{36}\.json$/.test(name)).sort()) {
      try {
        const snapshot = gameInstallationSnapshotSchema.parse(await readBoundedJson(path.join(this.stateDirectory, file)));
        if (file !== `${snapshot.runId}.json`) continue;
        this.validateRequest(snapshot.request);
        const expectedGameDir = path.join(path.resolve(snapshot.request.minecraftRoot), 'versions', snapshot.request.instanceId);
        if (snapshot.gameDir !== expectedGameDir || snapshot.installationRecordPath !== path.join(expectedGameDir, INSTALLATION_RECORD_NAME)) continue;
        const run: Run = { snapshot, controller: new AbortController(), save: Promise.resolve(), lastSaved: 0, stagingGeneration: snapshot.stagingGeneration };
        if (activeStatuses.has(snapshot.status) && !await this.hasLiveOwner(run)) {
          snapshot.status = 'interrupted'; snapshot.message = '上次安装被中断，可以从已下载的暂存文件继续。';
          for (const step of snapshot.steps) if (step.status === 'running') step.status = 'pending';
          // In-memory only: after a process death there is no lingeringWriters handle, and
          // staging/runtime may be half-written. Resume bumps generation instead of reuse.
          run.requiresFreshStaging = true;
          await this.persist(run);
          await this.release(run);
        }
        this.runs.set(snapshot.runId, run);
        if (!this.latestRunId || snapshot.updatedAt >= this.runs.get(this.latestRunId)!.snapshot.updatedAt) this.latestRunId = snapshot.runId;
      } catch { /* Unrecognized or invalid state files never become installation instructions. */ }
    }
  }
  async listMinecraftVersions(): Promise<GameVersionCatalog> {
    const now = Date.now();
    if (this.catalogCache && now - this.catalogCache.at < 10 * 60_000) {
      return structuredClone(this.catalogCache.value);
    }
    const diskCachePath = path.join(this.stateDirectory, 'catalog-cache.json');
    if (!this.catalogCache) {
      try {
        const raw = await readBoundedJson(diskCachePath, 2 * 1024 * 1024) as { fetchedAt?: number; catalog?: GameVersionCatalog };
        if (raw?.catalog?.latest?.release && Array.isArray(raw.catalog.versions) && raw.catalog.versions.length > 0 && typeof raw.fetchedAt === 'number' && now - raw.fetchedAt < 24 * 60 * 60_000) {
          this.catalogCache = { value: raw.catalog, at: raw.fetchedAt };
          // Stale-while-revalidate in the background if older than 10 minutes
          if (now - raw.fetchedAt >= 10 * 60_000) {
            void this.refreshMinecraftVersions(diskCachePath).catch(() => undefined);
          }
          return structuredClone(raw.catalog);
        }
      } catch { /* no valid disk cache */ }
    }
    return structuredClone(await this.refreshMinecraftVersions(diskCachePath));
  }
  private refreshMinecraftVersions(diskCachePath: string): Promise<GameVersionCatalog> {
    if (this.catalogInFlight) return this.catalogInFlight;
    const task = (async () => {
      const sources = await this.createSources(undefined, undefined, { waitForProbe: false });
      const catalog = await listMinecraftVersions(this.options.fetch, sources);
      const at = Date.now();
      this.catalogCache = { value: catalog, at };
      void atomicJson(diskCachePath, { fetchedAt: at, catalog }).catch(() => undefined);
      return catalog;
    })().finally(() => {
      if (this.catalogInFlight === task) this.catalogInFlight = undefined;
    });
    this.catalogInFlight = task;
    return task;
  }
  async listLoaderVersions(minecraftVersion: string, loader: GameInstallationLoader): Promise<LoaderVersionCatalog> {
    if (loader === 'vanilla') return { minecraftVersion, loader, versions: [] };
    const key = `${minecraftVersion}:${loader}`;
    const cached = this.loaderCache.get(key);
    if (cached && Date.now() - cached.at < 10 * 60_000) {
      return structuredClone(cached.value);
    }
    const existing = this.loaderInFlight.get(key);
    if (existing) return structuredClone(await existing);
    const task = (async () => {
      const sources = await this.createSources(undefined, undefined, { waitForProbe: false });
      const data = await listLoaderVersions(minecraftVersion, loader, this.options.fetch, sources);
      this.loaderCache.set(key, { value: data, at: Date.now() });
      return data;
    })().finally(() => {
      if (this.loaderInFlight.get(key) === task) this.loaderInFlight.delete(key);
    });
    this.loaderInFlight.set(key, task);
    return structuredClone(await task);
  }
  private async downloadSourceMode(): Promise<DownloadSourceMode> {
    return this.options.readDownloadSourceMode ? this.options.readDownloadSourceMode() : 'auto';
  }
  private getPreferredSource(waitForProbe: boolean): Promise<PreferredSource | undefined> {
    if (!this.options.resolvePreferredSource) return Promise.resolve(undefined);
    const now = Date.now();
    if (this.preferredSourceCache && now - this.preferredSourceCache.at < 10 * 60_000) {
      return Promise.resolve(this.preferredSourceCache.value);
    }
    if (!this.preferredSourceInFlight) {
      const probe = this.options.resolvePreferredSource().then((value) => {
        this.preferredSourceCache = { value, at: Date.now() };
        return value;
      }).finally(() => {
        if (this.preferredSourceInFlight === probe) this.preferredSourceInFlight = undefined;
      });
      this.preferredSourceInFlight = probe;
      void probe.catch(() => undefined);
    }
    return waitForProbe ? this.preferredSourceInFlight : Promise.resolve(this.preferredSourceCache?.value);
  }
  private async createSources(
    log?: (event: SourceEvent) => void,
    signal?: AbortSignal,
    options?: { waitForProbe?: boolean }
  ): Promise<InstallationSources> {
    const mode = await this.downloadSourceMode();
    const sources = new InstallationSources(mode, log, signal);
    if (mode === 'auto' && this.options.resolvePreferredSource) {
      const preferred = await this.getPreferredSource(options?.waitForProbe !== false).catch(() => undefined);
      if (preferred) sources.setPreferred(preferred);
    }
    return sources;
  }
  getSnapshot(runId = this.latestRunId): GameInstallationSnapshot | undefined {
    const snapshot = runId ? this.runs.get(runId)?.snapshot : undefined;
    return snapshot ? structuredClone(snapshot) : undefined;
  }
  getSnapshots(): GameInstallationSnapshot[] { return [...this.runs.values()].map((run) => structuredClone(run.snapshot)); }
  async start(input: GameInstallationRequest, provenance: GameInstallationProvenance = { type: 'launcher' }): Promise<GameInstallationSnapshot> {
    await this.initialize();
    if (this.starting || this.activeRunId) throw installationError('installation_busy', '已有游戏安装任务正在运行。');
    this.starting = true;
    try {
      const request = this.validateRequest(input);
      request.minecraftRoot = await safeDirectory(request.minecraftRoot, true);
      await safeDirectory(path.join(request.minecraftRoot, 'versions'), true);
      const gameDir = path.join(request.minecraftRoot, 'versions', request.instanceId);
      if (await exists(gameDir)) throw installationError('instance_exists', '目标实例目录已存在；请选择新实例名称，安装器不会覆盖原实例。');
      const runId = randomUUID();
      const createdAt = new Date().toISOString();
      const snapshot: GameInstallationSnapshot = {
        schemaVersion: 1, runId, request, provenance: gameInstallationProvenanceSchema.parse(provenance), status: 'queued',
        steps: stepIds.map((id) => ({ id, label: installationStepLabels[id], status: 'pending' })),
        progress: { completed: 0, total: stepIds.length, bytes: 0, totalBytes: 0 }, createdAt, updatedAt: createdAt,
        message: '安装任务已创建。', versionId: request.instanceId, gameDir, installationRecordPath: path.join(gameDir, INSTALLATION_RECORD_NAME)
      };
      const run: Run = { snapshot, controller: new AbortController(), save: Promise.resolve(), lastSaved: 0 };
      await this.reserve(run);
      try { await this.persist(run); } catch (error) { await this.release(run); throw error; }
      this.runs.set(runId, run); this.latestRunId = runId;
      this.launch(run);
      return this.getSnapshot(runId)!;
    } finally { this.starting = false; }
  }
  async resume(runId: string): Promise<GameInstallationSnapshot> {
    await this.initialize();
    if (this.starting || this.activeRunId) throw installationError('installation_busy', '已有游戏安装任务正在运行。');
    const run = this.requiredRun(runId);
    if (!resumableStatuses.has(run.snapshot.status)) throw installationError('not_resumable', '该任务当前不能恢复。');
    // Unconfirmed stop: staging may still be unsafe. Player retry discards it
    // and reinstalls from scratch — never resume into the quarantined tree.
    // After restart, load() marks orphaned actives with requiresFreshStaging so
    // continue likewise discards stale staging (new generation) without weakening
    // same-process lingeringWriters quarantine.
    const wasUnconfirmed = run.snapshot.errorCode === 'installation_cancel_unconfirmed';
    const discardStaleStaging = wasUnconfirmed || Boolean(run.requiresFreshStaging);
    this.starting = true;
    try {
      this.validateRequest(run.snapshot.request);
      await safeDirectory(run.snapshot.request.minecraftRoot);
      if (discardStaleStaging) {
        // Quarantine holds until outstanding writers are confirmed stopped — do not
        // reuse the same staging path while an abort-ignored download/Java child still owns it.
        const hadLingeringHandle = Boolean(run.lingeringWriters);
        if (run.lingeringWriters) {
          let lingerTimer: NodeJS.Timeout | undefined;
          const lingerOutcome = await Promise.race([
            run.lingeringWriters.then(() => 'stopped' as const, () => 'stopped' as const),
            new Promise<'timeout'>((resolve) => { lingerTimer = setTimeout(() => resolve('timeout'), this.options.lingerWritersTimeoutMs ?? 30_000); }),
          ]);
          if (lingerTimer) clearTimeout(lingerTimer);
          if (lingerOutcome === 'timeout') {
            throw installationError('not_resumable', '上次安装的后台步骤仍未结束，暂存仍在隔离中。请稍后再点「继续安装」。');
          }
          run.lingeringWriters = undefined;
        }
        const staging = this.stagingRoot(run);
        // After a process reload there is no lingeringWriters handle — never treat that as
        // "writers stopped". Leave the old leaf quarantined and skip deletion so a surviving
        // Java/download child cannot race a wipe or the next retry tree (Codex P1).
        if (hadLingeringHandle && inside(path.join(run.snapshot.request.minecraftRoot, '.companion-install-staging'), staging)) {
          try {
            // Lexical inside() alone is not enough: a junctioned staging leaf would
            // redirect recursive rm into an unrelated tree (Codex P1).
            if (await exists(staging)) {
              await safeDirectory(staging);
              await rm(staging, { recursive: true, force: true });
            }
          } catch {
            throw installationError('not_resumable', '无法清理未确认的暂存目录，请稍后再试或更换实例名称。');
          }
          if (await exists(staging)) {
            throw installationError('not_resumable', '无法清理未确认的暂存目录，请稍后再试或更换实例名称。');
          }
        }
        // New generation (persisted) so retry never reuses a leaf still owned by old writers.
        run.stagingGeneration = (run.stagingGeneration ?? run.snapshot.stagingGeneration ?? 0) + 1;
        run.snapshot.stagingGeneration = run.stagingGeneration;
        run.snapshot.stagingQuarantined = true;
        // Unconfirmed cancel never publishes; a versions/ leaf means something else owns it.
        // Interrupted-after-restart may already have committed — defer to the record check below.
        if (wasUnconfirmed && await exists(run.snapshot.gameDir)) {
          throw installationError('instance_exists', '目标目录已经存在且不属于可恢复的安装，未覆盖任何文件。请更换实例名称后重试。');
        }
      }
      if (await exists(run.snapshot.gameDir)) {
        await safeDirectory(run.snapshot.gameDir);
        const record = gameInstallationRecordSchema.safeParse(await readBoundedJson(run.snapshot.installationRecordPath).catch(() => undefined));
        if (record.success && record.data.runId === runId && record.data.gameDir === run.snapshot.gameDir) {
          run.snapshot.status = 'ready'; run.snapshot.message = '安装已经提交，已恢复完成记录。';
          run.snapshot.steps.forEach((step) => { step.status = 'completed'; });
          run.snapshot.progress.completed = stepIds.length;
          delete run.snapshot.stagingQuarantined;
          run.requiresFreshStaging = false;
          await this.persist(run); return this.getSnapshot(runId)!;
        }
        throw installationError('instance_exists', '目标目录已经存在且不属于本次安装，未覆盖任何文件。');
      }
      run.controller = new AbortController();
      run.snapshot.status = 'queued';
      if (run.requiresFreshStaging) run.requiresFreshStaging = false;
      run.snapshot.message = discardStaleStaging
        ? (wasUnconfirmed ? '已丢弃未确认的暂存，正在重新安装。' : '上次安装被中断，已丢弃不完整的暂存并重新安装。')
        : '正在恢复安装，已有暂存文件会重新校验。';
      delete run.snapshot.errorCode;
      run.snapshot.steps.forEach((step) => { step.status = 'pending'; }); run.snapshot.progress.completed = 0;
      run.snapshot.progress.bytes = 0; run.snapshot.progress.totalBytes = 0; delete run.snapshot.progress.speedBytesPerSec; delete run.snapshot.progress.etaSeconds;
      await this.reserve(run);
      try { await this.persist(run); } catch (error) { await this.release(run); throw error; }
      this.latestRunId = runId; this.launch(run);
      return this.getSnapshot(runId)!;
    } finally { this.starting = false; }
  }
  async cancel(runId: string): Promise<GameInstallationSnapshot> {
    await this.initialize();
    const run = this.requiredRun(runId);
    if (activeStatuses.has(run.snapshot.status) && !run.operation) throw installationError('external_installation_active', '该安装由另一个服务进程执行，请在原窗口中取消。');
    if (activeStatuses.has(run.snapshot.status) && !run.committed) {
      run.controller.abort(); run.snapshot.status = 'canceling'; run.snapshot.message = '正在取消安装并等待当前步骤安全结束。';
      await this.persist(run);
    }
    return this.getSnapshot(runId)!;
  }
  async whenSettled(runId: string): Promise<GameInstallationSnapshot> {
    await this.initialize();
    const run = this.requiredRun(runId);
    if (run.operation) await run.operation;
    return this.getSnapshot(runId)!;
  }
  private requiredRun(runId: string): Run {
    const run = this.runs.get(runId);
    if (!run) throw installationError('run_not_found', '找不到所选安装任务。');
    return run;
  }
  private validateRequest(input: GameInstallationRequest): GameInstallationRequest {
    const parsed = gameInstallationRequestSchema.safeParse(input);
    if (!parsed.success) throw installationError('invalid_request', '游戏安装参数无效。');
    const request = parsed.data;
    request.minecraftRoot = localAbsolute(request.minecraftRoot);
    if (/[<>:"|?*]/.test(request.instanceId) || /[. ]$/.test(request.instanceId) || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(request.instanceId)) throw installationError('invalid_request', '实例名称包含 Windows 不支持的字符或保留名称。');
    if (request.javaPath) request.javaPath = localAbsolute(request.javaPath);
    if (request.loader === 'forge') {
      request.loaderVersion ??= '47.3.33';
      const version = /^47\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(request.loaderVersion);
      if (request.minecraftVersion !== '1.20.1' || !version || (Number(version[1]) < 3 || (Number(version[1]) === 3 && Number(version[2]) < 33))) throw installationError('unsupported_loader', '当前 Forge 安装支持 Minecraft 1.20.1 和 Forge 47.3.33 至 48.0.0 之前的数值版本。');
    }
    if (request.loader === 'fabric' && !request.loaderVersion) throw installationError('invalid_request', '请选择 Fabric Loader 版本。');
    if (request.loader === 'neoforge' && !request.loaderVersion) throw installationError('invalid_request', '请选择 NeoForge 版本。');
    if (request.loader !== 'vanilla' && request.instanceId === request.minecraftVersion) throw installationError('invalid_request', '加载器实例名称必须与 Minecraft 基础版本不同，避免产生循环继承。');
    return request;
  }
  private lockPath(snapshot: GameInstallationSnapshot): string {
    const identity = `${snapshot.request.minecraftRoot.toLowerCase()}\n${snapshot.request.instanceId.toLowerCase()}`;
    return path.join(this.stateDirectory, 'locks', `${createHash('sha256').update(identity).digest('hex')}.json`);
  }
  private async reserve(run: Run): Promise<void> {
    const filePath = this.lockPath(run.snapshot);
    try { await writeFile(filePath, JSON.stringify({ runId: run.snapshot.runId, pid: process.pid }), { encoding: 'utf8', flag: 'wx' }); }
    catch (error) {
      if (hasCode(error, 'EEXIST')) throw installationError('instance_reserved', '该实例名称正由另一个安装任务使用。');
      throw error;
    }
  }
  private async hasLiveOwner(run: Run): Promise<boolean> {
    try {
      const owner = await readBoundedJson(this.lockPath(run.snapshot), 4096) as { runId?: string; pid?: number };
      if (owner.runId !== run.snapshot.runId || !Number.isSafeInteger(owner.pid) || owner.pid! <= 0) return false;
      try { process.kill(owner.pid!, 0); return true; }
      catch (error) { return hasCode(error, 'EPERM'); }
    } catch (error) { if (hasCode(error, 'ENOENT')) return false; throw error; }
  }
  private async release(run: Run): Promise<void> {
    const filePath = this.lockPath(run.snapshot);
    try {
      const record = await readBoundedJson(filePath, 4096) as { runId?: string };
      if (record.runId === run.snapshot.runId) await rm(filePath);
    } catch (error) { if (!hasCode(error, 'ENOENT')) throw error; }
  }
  private stagingRoot(run: Run): string {
    const generation = run.stagingGeneration ?? 0;
    const leaf = generation > 0 ? `${run.snapshot.runId}-r${generation}` : run.snapshot.runId;
    return path.join(run.snapshot.request.minecraftRoot, '.companion-install-staging', leaf);
  }
  private persist(run: Run): Promise<void> {
    run.snapshot.updatedAt = new Date().toISOString();
    const snapshot = structuredClone(run.snapshot);
    run.save = run.save.catch(() => undefined).then(() => atomicJson(path.join(this.stateDirectory, `${snapshot.runId}.json`), snapshot));
    run.lastSaved = Date.now();
    return run.save;
  }
  private launch(run: Run): void {
    this.activeRunId = run.snapshot.runId;
    run.operation = this.execute(run).finally(() => { if (this.activeRunId === run.snapshot.runId) this.activeRunId = undefined; });
    void run.operation.catch(() => undefined);
  }
  private async execute(run: Run): Promise<GameInstallationSnapshot> {
    const snapshot = run.snapshot;
    const stagingRoot = this.stagingRoot(run);
    // Declared outside try so failure/stall can still persist the source timeline (P2).
    const sourceEvents: SourceEvent[] = [];
    const seenSourceNotices = new Set<string>();
    let lastSourceNotice: string | undefined;
    /** Real download-source failure evidence (not probe / official-only). */
    let sawSourceSwitchFailure = false;
    let speedExpireTimer: ReturnType<typeof setInterval> | undefined;
    let clearSpeedEta: (() => void) | undefined;
    try {
      await safeDirectory(stagingRoot, true);
      snapshot.status = 'running';
      const isTransientTemurinNotice = (notice: string | undefined) =>
        notice === SOURCE_EVENT_NOTICES.temurinDownload
        || notice === SOURCE_EVENT_NOTICES.temurinVerify
        || notice === SOURCE_EVENT_NOTICES.temurinExtract
        || notice === SOURCE_EVENT_NOTICES.temurinFallback;
      const publishSourceEvent = (event: SourceEvent) => {
        sourceEvents.push(event);
        if (event.event === 'fallback' || event.event === 'circuit-open') {
          sawSourceSwitchFailure = true;
        }
        // Temurin verified clears sticky extract/download notices (Codex P2).
        if (event.event === 'verified' && event.file === 'temurin') {
          lastSourceNotice = undefined;
          const stepLabel = snapshot.steps.find((step) => step.status === 'running')?.label;
          snapshot.message = stepLabel ?? 'Java 运行环境已就绪';
          void this.persist(run).catch(() => undefined);
          return;
        }
        const key = sourceEventNoticeKey(event);
        const notice = sourceEventNotice(event);
        if (!key || !notice || seenSourceNotices.has(key)) return;
        seenSourceNotices.add(key);
        lastSourceNotice = notice;
        const stepLabel = snapshot.steps.find((step) => step.status === 'running')?.label;
        snapshot.message = stepLabel ? `${stepLabel} — ${notice}` : notice;
        void this.persist(run).catch(() => undefined);
      };
      const sources = await this.createSources(publishSourceEvent, run.controller.signal);
      // Rolling window for speed/ETA shown on the downloads page (optional schema fields).
      // Expire when bytes stop moving — progress() only fires on change, so a timer clears stale live rates.
      // Longer than executePlan 5s byte watchdog so healthy downloads do not flicker.
      const SPEED_IDLE_EXPIRE_MS = 12_000;
      let speedSampleAt = Date.now();
      let speedSampleBytes = 0;
      let speedBytesPerSec = 0;
      let lastByteProgressAt = Date.now();
      clearSpeedEta = () => {
        speedBytesPerSec = 0;
        delete snapshot.progress.speedBytesPerSec;
        delete snapshot.progress.etaSeconds;
      };
      speedExpireTimer = setInterval(() => {
        if (Date.now() - lastByteProgressAt < SPEED_IDLE_EXPIRE_MS) return;
        if (snapshot.progress.speedBytesPerSec === undefined && snapshot.progress.etaSeconds === undefined) return;
        clearSpeedEta?.();
        void this.persist(run).catch(() => undefined);
      }, 1_000);
      const allowTemurinGithubProxies = this.options.readAllowTemurinGithubProxies
        ? await this.options.readAllowTemurinGithubProxies()
        : false;
      const context: InstallationEngineContext = { request: snapshot.request, stagingRoot, signal: run.controller.signal,
        downloadSourceMode: sources.mode,
        allowTemurinGithubProxies: allowTemurinGithubProxies === true,
        sources,
        sourceLog: publishSourceEvent,
        progress: (bytes, totalBytes) => {
          const safeBytes = Number.isFinite(bytes) ? Math.max(0, bytes) : 0;
          const safeTotal = Number.isFinite(totalBytes) ? Math.max(0, totalBytes) : 0;
          if (safeBytes !== snapshot.progress.bytes) lastByteProgressAt = Date.now();
          snapshot.progress.bytes = safeBytes;
          snapshot.progress.totalBytes = safeTotal;
          const now = Date.now();
          const elapsedSec = (now - speedSampleAt) / 1000;
          if (elapsedSec >= 0.5) {
            const delta = safeBytes - speedSampleBytes;
            if (delta >= 0) {
              speedBytesPerSec = delta / elapsedSec;
            }
            speedSampleAt = now;
            speedSampleBytes = safeBytes;
          }
          if (speedBytesPerSec > 0) {
            snapshot.progress.speedBytesPerSec = speedBytesPerSec;
            snapshot.progress.etaSeconds = safeTotal > safeBytes
              ? (safeTotal - safeBytes) / speedBytesPerSec
              : 0;
          } else {
            clearSpeedEta?.();
          }
          if (now - run.lastSaved > 500) void this.persist(run).catch(() => undefined);
        } };
      for (const step of snapshot.steps) {
        if (!run.committed) context.signal.throwIfAborted();
        step.status = 'running'; snapshot.currentStep = step.id;
        snapshot.message = lastSourceNotice ? `${step.label} — ${lastSourceNotice}` : step.label;
        snapshot.progress.bytes = 0; snapshot.progress.totalBytes = 0;
        clearSpeedEta?.();
        speedSampleAt = Date.now();
        speedSampleBytes = 0;
        lastByteProgressAt = Date.now();
        await this.persist(run);
        if (step.id === 'java') {
          context.javaPath = await this.engine.ensureJava(context);
          snapshot.javaPath = inside(stagingRoot, context.javaPath) ? path.join(snapshot.request.minecraftRoot, path.relative(stagingRoot, context.javaPath)) : context.javaPath;
          // Scope Temurin progress notices to the Java step only (Codex P2).
          if (isTransientTemurinNotice(lastSourceNotice)) lastSourceNotice = undefined;
        } else if (step.id === 'minecraft') await this.engine.installMinecraft(context);
        else if (step.id === 'loader') await this.engine.installLoader(context);
        else if (step.id === 'dependencies') await this.engine.installDependencies(context);
        else if (step.id === 'natives') await this.engine.prepareNatives(context);
        else await this.commit(run);
        if (!run.committed) context.signal.throwIfAborted();
        step.status = 'completed'; snapshot.progress.completed += 1;
        await this.persist(run);
      }
      if (speedExpireTimer) clearInterval(speedExpireTimer);
      clearSpeedEta?.();
      snapshot.status = 'ready'; snapshot.message = '游戏实例已安装完成，可以进行账号与启动检查。';
      delete snapshot.errorCode;
      delete snapshot.stagingQuarantined;
      await this.persist(run);
      await safeDirectory(path.join(this.stateDirectory, 'sources'), true).catch(() => undefined);
      await atomicJson(path.join(this.stateDirectory, 'sources', snapshot.runId + '.json'), { schemaVersion: 1, events: sourceEvents }).catch(() => undefined);
      // Only our UUID-owned staging tree is removed. User instances and shared resources are retained.
      if (inside(path.join(snapshot.request.minecraftRoot, '.companion-install-staging'), stagingRoot) && await exists(stagingRoot)) {
        try {
          await safeDirectory(stagingRoot);
          await rm(stagingRoot, { recursive: true, force: true });
        } catch { /* best-effort success-path cleanup */ }
      }
    } catch (error) {
      if (speedExpireTimer) clearInterval(speedExpireTimer);
      clearSpeedEta?.();
      const canceled = run.controller.signal.aborted;
      const unconfirmed = error instanceof GameInstallationError && error.code === 'installation_cancel_unconfirmed';
      if (unconfirmed && error instanceof GameInstallationError) {
        const lingering = (error as GameInstallationError & { lingeringWriters?: Promise<void> }).lingeringWriters;
        if (lingering) run.lingeringWriters = lingering;
        run.snapshot.stagingQuarantined = true;
        run.snapshot.stagingGeneration = run.stagingGeneration ?? 0;
      }
      snapshot.status = unconfirmed ? 'failed' : canceled ? 'canceled' : error instanceof GameInstallationError && error.code === 'needs_java' ? 'needs_java' : 'failed';
      snapshot.errorCode = unconfirmed ? 'installation_cancel_unconfirmed' : canceled ? 'installation_canceled' : error instanceof GameInstallationError ? error.code : 'installation_failed';
      // For an unconfirmed cancellation the engine's own message is the
      // user-visible one: it distinguishes a watchdog stall ("no progress
      // for a long time, check your network") from a plain unconfirmed
      // stop. Overwriting it here with a fixed string made the UI and the
      // persisted task hide the stall even though the diagnostic file
      // carried it (R3R6-STALL-UI-1). The fixed string stays only as a
      // fallback for an empty engine message.
      snapshot.message = unconfirmed ? (error instanceof GameInstallationError && error.message.trim() ? error.message : '安装任务未能确认已经停止，不安全的暂存已隔离。请点「继续安装」丢弃暂存并重新安装。') : canceled ? '安装已取消；暂存内容保留供恢复，原实例未被覆盖。' : error instanceof GameInstallationError ? error.message : '游戏安装失败，暂存文件已保留；请检查网络与运行环境后恢复。';
      const current = snapshot.steps.find((step) => step.status === 'running');
      if (current) current.status = unconfirmed ? 'failed' : canceled ? 'canceled' : 'failed';
      // Remap stall → sources_unavailable ONLY for download-phase stalls that
      // saw fallback/circuit-open and made no byte progress. Loader/Forge
      // processor stalls keep installation_stalled (or loader_processor_failed).
      const downloadSteps = new Set<GameInstallationStep['id']>(['java', 'minecraft', 'dependencies', 'natives']);
      const downloadPhaseStall = !!snapshot.currentStep && downloadSteps.has(snapshot.currentStep);
      const noByteProgress = !snapshot.progress.bytes;
      if (!canceled
        && snapshot.errorCode === 'installation_stalled'
        && sawSourceSwitchFailure
        && downloadPhaseStall
        && noByteProgress) {
        snapshot.errorCode = 'sources_unavailable';
        snapshot.message = sourcesUnavailableError().message;
      }
      if (!canceled) {
        // Best effort: a failed diagnostic write must never mask the outcome.
        const diagnostic = {
          schemaVersion: 1, runId: snapshot.runId, step: snapshot.currentStep, at: new Date().toISOString(),
          errorName: safeErrorName(error),
          ...(error instanceof GameInstallationError ? { errorCode: error.code } : {}),
          message: redactDiagnosticText(error instanceof Error ? error.message : String(error))
        };
        await writeFile(path.join(stagingRoot, 'installation-diagnostic.json'), `${JSON.stringify(diagnostic, null, 2)}\n`, 'utf8').catch(() => undefined);
      }
      // Persist source timeline on failure/stall too (was success-path only — P2).
      await safeDirectory(path.join(this.stateDirectory, 'sources'), true).catch(() => undefined);
      await atomicJson(path.join(this.stateDirectory, 'sources', snapshot.runId + '.json'), { schemaVersion: 1, events: sourceEvents }).catch(() => undefined);
      await this.persist(run);
    } finally { await this.release(run); }
    return structuredClone(snapshot);
  }
  private async commit(run: Run): Promise<void> {
    const { snapshot } = run;
    const root = snapshot.request.minecraftRoot;
    const stage = this.stagingRoot(run);
    const signal = run.controller.signal;
    await safeDirectory(root); await safeDirectory(path.join(root, 'versions'));
    if (await exists(snapshot.gameDir)) throw installationError('instance_exists', '目标实例目录在安装期间被创建，已停止提交且未覆盖。');
    const source = path.join(stage, 'versions', snapshot.request.instanceId);
    await safeDirectory(source);
    await validateOutputTree(source, signal);
    if (!await exists(path.join(source, `${snapshot.request.instanceId}.json`))) throw installationError('incomplete_installation', '安装输出缺少实例版本描述，不能标记为完成。');
    for (const directory of ['assets', 'libraries', 'runtime']) await mergeNewFiles(path.join(stage, directory), path.join(root, directory), signal);
    for (const id of await readdir(path.join(stage, 'versions'))) {
      if (id === snapshot.request.instanceId || id.startsWith('.')) continue;
      await mergeNewFiles(path.join(stage, 'versions', id), path.join(root, 'versions', id), signal, { existingDirectoryMustBeComplete: true });
    }
    signal.throwIfAborted();
    const record = gameInstallationRecordSchema.parse({ schemaVersion: 1, status: 'ready', runId: snapshot.runId,
      instanceId: snapshot.request.instanceId, gameDir: snapshot.gameDir, minecraftVersion: snapshot.request.minecraftVersion,
      loader: snapshot.request.loader, ...(snapshot.request.loaderVersion ? { loaderVersion: snapshot.request.loaderVersion } : {}),
      ...(snapshot.javaPath ? { javaPath: snapshot.javaPath } : {}), provenance: snapshot.provenance,
      installedAt: new Date().toISOString(), installer: '@xmcl/installer@6.3.7' });
    await atomicJson(path.join(source, INSTALLATION_RECORD_NAME), record);
    await safeDirectory(path.dirname(snapshot.gameDir));
    if (await exists(snapshot.gameDir)) throw installationError('instance_exists', '目标实例目录已存在，未覆盖原实例。');
    await rename(source, snapshot.gameDir);
    run.committed = true;
  }
}



