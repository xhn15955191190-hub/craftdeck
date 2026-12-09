import './installation/undiciPausedGuard.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AsyncSafeStorageAdapter } from '../desktop/openAiSecureCredentialStore.js';
import type { LauncherDefaults, RemotePackRequest } from '../desktop/fullLauncherApi.js';
import { LauncherAccountService } from './accounts/launcherAccountService.js';
import { GameInstallationService, INSTALLATION_RECORD_NAME } from './installation/gameInstallationService.js';
import { XmclInstallationEngine, type InstallationFetch, type GameInstallationEngine } from './installation/xmclInstallationEngine.js';
import type { SourceFaultMode } from './installation/sourceFaultInjection.js';
import { createInstallationDownloadOptions } from './installation/installationTransport.js';
import { resolvePreferredSource } from './installation/downloadSourcePolicy.js';
import { gameInstallationRecordSchema, type GameInstallationRecord } from '../desktop/gameInstallationSchemas.js';
import { LauncherIntegrations } from './launcherIntegrations.js';
import { ContentProviderClient } from './content/contentProviders.js';
import { loadMcmodCatalog } from './content/mcmodCatalogLoader.js';
import { ContentCoordinator, assertContentReady, writeJson } from './content/contentCoordinator.js';
import { PackCoordinator } from './content/packCoordinator.js';
import { assertRegularDirectory, ContentError } from './content/contentHttp.js';
import { AuthlibInjectorProvider } from './authlibInjector.js';
import { readLauncherSettings, saveLauncherSettings, validateJavaPath } from './launcherSettings.js';
import { discoverJavaRuntimes } from './javaRuntimeManager.js';
import { pickBestJavaRuntime } from './runtimeAdvisor.js';
import { validateInstanceVersionId, readInstanceMetadataStore, updateInstanceMetadata } from './instanceMetadata.js';
import { mergeInstanceLaunchSettings } from './instanceManager.js';
import { parseInstalledVersion } from './versionParser.js';
import { offlineLaunchIdentity, type LaunchIdentity } from './launchIdentity.js';
import { MinecraftLauncher, type MinecraftLauncherStartResult } from './minecraftLauncher.js';
import type { LaunchServerAddress } from './launchCommandBuilder.js';

export class FullLauncherService {
  readonly integrations: LauncherIntegrations;
  readonly accounts: LauncherAccountService;
  readonly games: GameInstallationService;
  readonly provider: ContentProviderClient;
  readonly content: ContentCoordinator;
  readonly packs: PackCoordinator;
  private readonly authlib: AuthlibInjectorProvider;
  private initialization?: Promise<void>;
  private launching = false;
  private accountMutations = 0;
  private resourceMutations = 0;
  private locationWrite: Promise<unknown> = Promise.resolve();
  constructor(private readonly options: {
    privateDirectory: string; defaultMinecraftRoot: string; launcherSettingsPath: string; instancesPath: string;
    minecraftLauncher: MinecraftLauncher; safeStorage: AsyncSafeStorageAdapter;
    isLegacyRepairActive?: () => boolean;
    /** Optional install fetch (test fault injection). Defaults to global fetch. */
    installationFetch?: InstallationFetch;
    /** Optional content/modpack fetch (Electron Chromium net.fetch in desktop runtime). */
    contentFetch?: typeof fetch;
    /** Active test-only source fault mode (null when inert). */
    sourceFaultMode?: SourceFaultMode | null;
    /** Optional XMCL download options (may include faulting undici dispatcher). */
    installationDownloadOptions?: ReturnType<typeof createInstallationDownloadOptions>;
  }) {
    if (!path.isAbsolute(options.privateDirectory) || !path.isAbsolute(options.defaultMinecraftRoot)) throw new TypeError('Absolute launcher directories required');
    this.integrations = new LauncherIntegrations(path.join(options.privateDirectory, 'integrations'), options.safeStorage);
    this.accounts = new LauncherAccountService({ storageDirectory: path.join(options.privateDirectory, 'accounts'), safeStorage: options.safeStorage,
      readMicrosoftClientId: this.integrations.readMicrosoftClientId });
    const installationFetch = options.installationFetch ?? fetch;
    const engine: GameInstallationEngine | undefined = (options.installationDownloadOptions || options.sourceFaultMode)
      ? new XmclInstallationEngine(installationFetch, 30_000, { downloadOptions: options.installationDownloadOptions, sourceFaultMode: options.sourceFaultMode ?? null })
      : undefined;
    this.games = new GameInstallationService({
      stateDirectory: path.join(options.privateDirectory, 'installations'),
      fetch: installationFetch,
      engine,
      readDownloadSourceMode: async () => (await readLauncherSettings(this.options.launcherSettingsPath)).downloadSourceMode ?? 'auto',
      readAllowTemurinGithubProxies: async () => (await readLauncherSettings(this.options.launcherSettingsPath)).allowTemurinGithubProxies === true,
      resolvePreferredSource: async () => resolvePreferredSource(installationFetch)
    });
    const readContentMirrorUrl = async (): Promise<string | undefined> => {
      try {
        const value = (await readLauncherSettings(this.options.launcherSettingsPath)).contentMirrorUrl?.trim();
        return value || undefined;
      } catch {
        return undefined;
      }
    };
    this.provider = new ContentProviderClient({
      fetch: options.contentFetch,
      readCurseForgeKey: this.integrations.readCurseForgeKey,
      mcmodCatalog: () => loadMcmodCatalog({
        cacheDirectory: path.join(options.privateDirectory, 'content', 'mcmod-catalog')
      })
    });
    this.content = new ContentCoordinator(this.provider, {
      stateDirectory: path.join(options.privateDirectory, 'content'),
      fetch: options.contentFetch,
      readContentMirrorUrl
    });
    this.packs = new PackCoordinator(this.games, this.provider, {
      stateDirectory: path.join(options.privateDirectory, 'packs'),
      fetch: options.contentFetch,
      readContentMirrorUrl
    });
    this.authlib = new AuthlibInjectorProvider(path.join(options.privateDirectory, 'authlib-injector'));
  }
  initialize(): Promise<void> { return this.initialization ??= this.initializeInternal(); }
  private async initializeInternal() {
    await this.integrations.initialize(); await this.games.initialize();
    await this.content.initialize(); await this.packs.initialize(); await this.accounts.getCatalog();
    await fs.mkdir(this.options.defaultMinecraftRoot, { recursive: true }); await assertRegularDirectory(this.options.defaultMinecraftRoot);
    // Pre-warm version catalog and Chinese localization index in the background so opening "下载" is instant.
    void this.games.listMinecraftVersions().catch(() => undefined);
    void this.provider.preloadLocalization().catch(() => undefined);
  }
  async defaults(): Promise<LauncherDefaults> { await this.initialize(); return { ...await this.integrations.getStatus(),
    minecraftRoot: this.options.defaultMinecraftRoot, accountsLocked: this.launching }; }

  /** Called by the fixed public account handlers. Includes long polling until its commit is settled. */
  async withAccountMutation<T>(action: () => Promise<T>): Promise<T> {
    if (this.launching) throw new ContentError('launcher_account_locked', '游戏正在准备启动，请稍后再修改启动账号。');
    this.accountMutations++;
    try { await this.initialize(); return await action(); } finally { this.accountMutations--; }
  }
  /** Acquire before the first await so launch and a resource preflight cannot race. */
  async withResourceMutation<T>(action: () => Promise<T>): Promise<T> {
    this.assertResourceMutationAllowed();
    if (this.resourceMutations || ['running', 'canceling'].includes(this.content.getSnapshot().status)
      || ['running', 'canceling'].includes(this.packs.getSnapshot().status)) throw new ContentError('content_busy', '已有资源任务正在进行，请等待完成或取消。');
    this.resourceMutations++;
    try {
      await this.initialize(); this.assertResourceMutationAllowed();
      // Initialization can restore a task owned by another live process.
      if (['running', 'canceling'].includes(this.content.getSnapshot().status)
        || ['running', 'canceling'].includes(this.packs.getSnapshot().status)) throw new ContentError('content_busy', '已有资源任务正在进行，请等待完成或取消。');
      return await action();
    } finally { this.resourceMutations--; }
  }
  assertResourceMutationAllowed() {
    if (this.launching || this.options.minecraftLauncher.getSnapshot().status === 'running') throw new ContentError('launcher_game_running', '请先关闭游戏，再修改实例中的模组或整合包文件。');
  }
  installRemotePack(request: RemotePackRequest) { return this.packs.startRemote(request); }
  /** Persisted separate game directories for one Minecraft root, keyed by versionId. */
  async knownGameDirectories(minecraftRoot: string): Promise<Record<string, string>> {
    const all = await this.locations();
    const fold = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
    const wanted = fold(minecraftRoot);
    const result: Record<string, string> = {};
    for (const entry of Object.values(all)) if (fold(entry.minecraftRoot) === wanted) result[entry.versionId] = entry.gameDir;
    return result;
  }
  private async resolveEffectiveGameDir(options: {
    root: string;
    id: string;
    loaderType: string;
    record?: GameInstallationRecord;
    isolationMode: 'all' | 'modded' | 'off';
  }): Promise<{ gameDir: string; isolationMode: 'isolated' | 'shared' | 'custom' }> {
    const isolatedDir = path.join(options.root, 'versions', options.id);
    const explicit = (await this.locations())[this.locationKey(options.root, options.id)]?.gameDir;
    const classify = (dir: string): 'isolated' | 'shared' | 'custom' => {
      const norm = (v: string) => (process.platform === 'win32' ? path.resolve(v).toLowerCase() : path.resolve(v));
      if (norm(dir) === norm(isolatedDir)) return 'isolated';
      if (norm(dir) === norm(options.root)) return 'shared';
      return 'custom';
    };
    if (explicit) {
      return { gameDir: explicit, isolationMode: classify(explicit) };
    }
    if (options.isolationMode === 'off') {
      return { gameDir: options.root, isolationMode: 'shared' };
    }
    if (options.isolationMode === 'all') {
      const dir = options.record?.gameDir ?? isolatedDir;
      return { gameDir: dir, isolationMode: classify(dir) };
    }
    // 'modded': isolate modded instances, keep vanilla on shared .minecraft root
    if (options.loaderType === 'vanilla') {
      return { gameDir: options.root, isolationMode: 'shared' };
    }
    const dir = options.record?.gameDir ?? isolatedDir;
    return { gameDir: dir, isolationMode: classify(dir) };
  }

  async resolveInstanceGameDirectory(request: { minecraftRoot: string; versionId: string }) {
    await this.initialize();
    const root = await assertRegularDirectory(request.minecraftRoot); const id = validateInstanceVersionId(request.versionId);
    const version = await parseInstalledVersion(root, id); const record = await this.readInstallation(root, id);
    if (record) await this.assertManagedReady(record);
    const settings = await readLauncherSettings(this.options.launcherSettingsPath).catch(() => undefined);
    const isolationPref = settings?.versionIsolationMode ?? 'all';
    const resolved = await this.resolveEffectiveGameDir({
      root,
      id,
      loaderType: version.loaderType,
      record,
      isolationMode: isolationPref
    });
    const fabricLoaders = version.libraries.filter(library => library.name.startsWith('net.fabricmc:fabric-loader:'));
    const forgeLoaders = [...new Set(version.libraries.flatMap(library => {
      const match = /^net\.minecraftforge:(?:forge|fmlloader|fmlcore):[^-]+-([^:]+)(?::.*)?$/.exec(library.name);
      return match ? [match[1]!] : [];
    }))];
    return { gameDir: await assertRegularDirectory(resolved.gameDir), isolationMode: resolved.isolationMode, minecraftVersion: version.minecraftVersion,
      loader: version.loaderType, ...(version.loaderType === 'fabric' ? { loaderVersion: fabricLoaders.length === 1 ? fabricLoaders[0]!.name.split(':')[2] : undefined }
        : version.loaderType === 'forge' ? { loaderVersion: forgeLoaders.length === 1 ? forgeLoaders[0] : undefined } : {}) };
  }
  async resolveContentLocation(request: { minecraftRoot: string; versionId: string }) {
    const location = await this.resolveInstanceGameDirectory(request);
    if (!['vanilla', 'forge', 'fabric', 'quilt', 'neoforge'].includes(location.loader)) throw new ContentError('launcher_loader_unsupported', '该实例加载器暂不支持在线资源安装。');
    return { ...location, loader: location.loader as 'vanilla' | 'forge' | 'fabric' | 'quilt' | 'neoforge' };
  }

  async adoptInstallation(runId: string) {
    await this.initialize(); const snapshot = this.games.getSnapshot(runId);
    if (!snapshot || snapshot.status !== 'ready') throw new ContentError('launcher_installation_not_ready', '该安装任务尚未完成。');
    return this.adoptLocation(snapshot.request.minecraftRoot, snapshot.versionId);
  }
  async adoptLocation(minecraftRoot: string, versionId: string) {
    const root = await assertRegularDirectory(minecraftRoot); const id = validateInstanceVersionId(versionId);
    const record = await this.readInstallation(root, id);
    if (!record) throw new ContentError('launcher_installation_not_owned', '实例缺少本软件的完整安装记录。');
    await this.assertManagedReady(record);
    // Seed the shared directory store from the installation record only when the
    // user has not already chosen a shared/custom directory (Codex P2). Re-adopt
    // must not silently overwrite an explicit mapping.
    const existingGameDir = (await this.locations())[this.locationKey(root, id)]?.gameDir;
    const gameDir = existingGameDir ?? record.gameDir;
    if (!existingGameDir) await this.writeGameDirectory(root, id, gameDir);
    const settings = await readLauncherSettings(this.options.launcherSettingsPath);
    const javaPath = record.javaPath ?? settings.javaPath;
    // Never overwrite global settings.javaPath with one version's managed JRE:
    // keeping global auto-selection ("") or user-picked Java intact prevents
    // installing e.g. 1.12.2 (Java 8) from breaking 1.21.4 (Java 21).
    await saveLauncherSettings({ ...settings, minecraftRoot: root, selectedVersionId: id }, this.options.launcherSettingsPath);
    await updateInstanceMetadata({ metadataPath: this.options.instancesPath, versionId: id, patch: { displayName: id } });
    return { minecraftRoot: root, versionId: id, gameDir, javaPath };
  }

  /** Read managed installation Java path for one version without failing on unmanaged instances. */
  async readInstanceManagedJavaPath(minecraftRoot: string, versionId: string): Promise<string | undefined> {
    try {
      const root = await assertRegularDirectory(minecraftRoot);
      const id = validateInstanceVersionId(versionId);
      const record = await this.readInstallation(root, id);
      return record?.javaPath?.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  /** Reset persisted authMode to offline when the active account was forgotten and none remains. */
  async syncOfflineAuthFallbackIfNeeded(): Promise<void> {
    const catalog = await this.accounts.getCatalog();
    if (catalog.activeAccountId) return;
    const settings = await readLauncherSettings(this.options.launcherSettingsPath);
    if (settings.authMode !== 'offline') {
      await saveLauncherSettings({ ...settings, authMode: 'offline' }, this.options.launcherSettingsPath);
    }
  }

  async setGameDirectory(request: { minecraftRoot: string; versionId: string; gameDir: string }) {
    return this.withResourceMutation(async () => {
    const root = await assertRegularDirectory(request.minecraftRoot); const id = validateInstanceVersionId(request.versionId);
    await assertRegularDirectory(path.join(root, 'versions', id)); const gameDir = await assertRegularDirectory(request.gameDir);
    return this.writeGameDirectory(root, id, gameDir);
    });
  }

  async clearGameDirectory(minecraftRoot: string, versionId: string): Promise<void> {
    const root = path.resolve(minecraftRoot);
    const id = validateInstanceVersionId(versionId);
    const action = this.locationWrite.catch(() => {}).then(async () => {
      const locations = await this.locations();
      const key = this.locationKey(root, id);
      if (!(key in locations)) return;
      delete locations[key];
      await writeJson(this.locationPath(), locations);
    });
    this.locationWrite = action;
    await action;
  }

  /** Queue a durable game-directory write shared by adopt and the settings toggle. */
  private writeGameDirectory(root: string, id: string, gameDir: string) {
    const action = this.locationWrite.catch(() => {}).then(async () => {
      const locations = await this.locations(); locations[this.locationKey(root, id)] = { minecraftRoot: root, versionId: id, gameDir };
      await writeJson(this.locationPath(), locations); return { gameDir };
    });
    this.locationWrite = action; return action;
  }

  /** Central start path used by the existing launcher button and workflows. No token leaves this method. */
  async startGame(payload: { minecraftRoot?: string; javaPath?: string; versionId?: string; serverHost?: string; serverPort?: number; worldName?: string } = {}): Promise<MinecraftLauncherStartResult> {
    payload = z.object({
      minecraftRoot: z.string().max(2048).optional(),
      javaPath: z.string().max(2048).optional(),
      versionId: z.string().max(200).optional(),
      serverHost: z.string().min(1).max(253).optional(),
      serverPort: z.number().int().min(1).max(65535).optional(),
      worldName: z.string().min(1).max(200).optional()
    }).strict().parse(payload);
    if ((payload.serverHost == null) !== (payload.serverPort == null)) {
      throw new ContentError('launcher_server_address_incomplete', '启动直连地址需要同时提供主机与端口。');
    }
    if (this.launching || this.accountMutations || this.resourceMutations) throw new ContentError('launcher_prepare_busy', '正在登录、修改实例或准备启动，请等待完成或取消。');
    this.launching = true;
    try {
      await this.initialize();
      if (['running', 'canceling'].includes(this.content.getSnapshot().status) || ['running', 'canceling'].includes(this.packs.getSnapshot().status)
        || this.options.isLegacyRepairActive?.()) {
        throw new ContentError('launcher_resources_busy', '资源安装尚未完成，请等待后再启动。');
      }
      const settings = await readLauncherSettings(this.options.launcherSettingsPath);
      const root = await assertRegularDirectory(payload.minecraftRoot || settings.minecraftRoot || this.options.defaultMinecraftRoot);
      const id = validateInstanceVersionId(payload.versionId || settings.selectedVersionId || '');
      const version = await parseInstalledVersion(root, id); const record = await this.readInstallation(root, id);
      if (record) await this.assertManagedReady(record);
      const metadata = (await readInstanceMetadataStore(this.options.instancesPath)).instances[id];
      const explicitPayloadJava = payload.javaPath && payload.javaPath !== settings.javaPath ? payload.javaPath : '';
      let resolvedJava = metadata?.customJavaPath || explicitPayloadJava || record?.javaPath || payload.javaPath || settings.javaPath;
      if (!resolvedJava.trim()) {
        const discovered = await discoverJavaRuntimes({ minecraftRoot: root }).catch(() => []);
        resolvedJava = pickBestJavaRuntime(version.minecraftVersion, discovered, version.requiredJavaMajor)?.path ?? '';
      }
      if (!resolvedJava.trim()) {
        throw new ContentError('launcher_java_required', '未检测到可用的 Java 运行时，请先安装或在设置中选择 Java。');
      }
      const base = { ...settings, minecraftRoot: root, selectedVersionId: id,
        javaPath: resolvedJava };
      const launchSettings = mergeInstanceLaunchSettings(base, metadata); validateJavaPath(launchSettings.javaPath);
      const resolvedDir = await this.resolveEffectiveGameDir({
        root,
        id,
        loaderType: version.loaderType,
        record,
        isolationMode: settings.versionIsolationMode ?? 'all'
      });
      const gameDir = await assertRegularDirectory(resolvedDir.gameDir); await assertContentReady(gameDir);
      const catalog = await this.accounts.getCatalog();
      let identity: LaunchIdentity;
      if (catalog.activeAccountId) {
        const resolved = await this.accounts.resolveLaunchIdentity({ accountId: catalog.activeAccountId });
        identity = { ...resolved, ...(resolved.requiresAuthlibInjector ? { authlibInjectorPath: await this.authlib.getJar() } : {}) };
      } else {
        // When no managed account is active (e.g. user deleted their Microsoft/Authlib account),
        // fall back cleanly to offline launch if no non-offline account remains selected.
        if (settings.authMode !== 'offline' && catalog.accounts.some((a) => a.provider !== 'offline')) {
          throw new ContentError('launcher_account_required', '请先选择有效的启动账号。');
        }
        identity = offlineLaunchIdentity(settings.playerName);
      }
      const serverAddress: LaunchServerAddress | undefined = payload.serverHost != null && payload.serverPort != null
        ? { host: payload.serverHost, port: payload.serverPort }
        : undefined;
      const worldName = typeof payload.worldName === 'string' && payload.worldName.trim() ? payload.worldName.trim() : undefined;
      const result = await this.options.minecraftLauncher.start({ minecraftRoot: root, version,
        settings: { ...launchSettings, playerName: identity.playerName, authMode: identity.kind }, identity, gameDirectory: gameDir, serverAddress, worldName });
      if (result.started) {
        try {
          await saveLauncherSettings({ ...settings, minecraftRoot: root, selectedVersionId: id,
            javaPath: settings.javaPath,
            playerName: identity.playerName, authMode: identity.kind }, this.options.launcherSettingsPath);
          await updateInstanceMetadata({ metadataPath: this.options.instancesPath, versionId: id, patch: { lastPlayedAt: new Date().toISOString() } });
        } catch { return { ...result, persistenceWarning: 'launcher_launch_metadata_not_saved' }; }
      }
      return result;
    } finally { this.launching = false; }
  }

  async dispose() {
    await this.accounts.dispose();
    const game = this.games.getSnapshot(); if (game && ['queued', 'running', 'canceling'].includes(game.status)) await this.games.cancel(game.runId);
    const content = this.content.getSnapshot(); if (content.runId && content.status === 'running') await this.content.cancel(content.runId);
    const pack = this.packs.getSnapshot(); if (pack.runId && pack.status === 'running') await this.packs.cancel(pack.runId);
    await this.options.minecraftLauncher.dispose();
  }
  private async readInstallation(root: string, id: string) {
    const file = path.join(root, 'versions', id, INSTALLATION_RECORD_NAME);
    try {
      const stat = await fs.lstat(file); if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536) throw new Error();
      const record = gameInstallationRecordSchema.parse(JSON.parse(await fs.readFile(file, 'utf8')));
      if (path.resolve(record.gameDir).toLowerCase() !== path.join(root, 'versions', id).toLowerCase() || record.instanceId !== id) throw new Error();
      return record;
    } catch (error) { if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined;
      throw new ContentError('launcher_installation_record_invalid', '实例安装记录无效，请检查或重新导入。'); }
  }
  private async assertManagedReady(record: GameInstallationRecord) {
    await assertContentReady(record.gameDir);
    if (record.provenance.type === 'launcher') return;
    // A pack first installs its base game. A crash before resource promotion must
    // never make that intermediate game look like a completed modpack.
    try {
      const file = path.join(record.gameDir, '.companion-pack.json'); const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 24 * 1024 * 1024) throw new Error();
      const pack = z.object({ schemaVersion: z.literal(1), minecraftVersion: z.string(), loader: z.string(),
        archiveSha256: z.string().regex(/^[a-f0-9]{64}$/), files: z.array(z.object({ path: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/) })).max(100000) })
        .parse(JSON.parse(await fs.readFile(file, 'utf8')));
      if (pack.minecraftVersion !== record.minecraftVersion || pack.loader !== record.loader) throw new Error();
    } catch { throw new ContentError('launcher_pack_incomplete', '整合包资源尚未完整提交，请完成导入后再使用这个实例。'); }
  }
  private locationPath() { return path.join(this.options.privateDirectory, 'game-directories.json'); }
  private locationKey(root: string, id: string) { return createHash('sha256').update(`${process.platform === 'win32' ? root.toLowerCase() : root}\0${id}`).digest('hex'); }
  private async locations(): Promise<Record<string, { minecraftRoot: string; versionId: string; gameDir: string }>> {
    try { const stat = await fs.lstat(this.locationPath()); if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024) throw new Error();
      return z.record(z.string().regex(/^[a-f0-9]{64}$/), z.object({ minecraftRoot: z.string().min(1).max(2048),
        versionId: z.string().min(1).max(200), gameDir: z.string().min(1).max(2048) }).strict()).parse(JSON.parse(await fs.readFile(this.locationPath(), 'utf8'))); }
    catch (error) { if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return {};
      throw new ContentError('launcher_game_directories_invalid', '游戏目录设置无法读取。'); }
  }
}

