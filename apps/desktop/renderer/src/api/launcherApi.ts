import type { FullLauncherApi } from '../../../../../src/desktop/fullLauncherApi.js';
import type {
  GameInstallationSnapshot,
  GameVersionCatalog,
  LoaderVersionCatalog
} from '../../../../../src/desktop/gameInstallationSchemas.js';
import type {
  LauncherAccountCatalog,
  LauncherMicrosoftLoginStart,
  LauncherYggdrasilLoginResult
} from '../../../../../src/desktop/launcherAccountSchemas.js';
import type {
  ContentInstallPlan,
  ContentInstallRequest,
  ContentProjectDetail,
  ContentProjectDetailRequest,
  ContentSearchRequest,
  ContentSearchResult,
  ContentTaskSnapshot,
  ContentTranslateRequest,
  ContentTranslateResult,
  ContentVersion,
  ContentVersionsRequest,
  InstalledContent,
  PackImportRequest,
  PackInspection
} from '../../../../../src/desktop/launcherContentSchemas.js';
import type { DownloadQueueSnapshot, DownloadSourceSettings, RepairPlan, RepairRunOperationResult } from '../../../../../src/launcher/downloadSchemas.js';
import type { JavaRuntimeInfo, JavaVersionInfo } from '../../../../../src/launcher/javaRuntimeManager.js';
import type {
  LauncherSettings,
  LauncherVersionInfo,
  MinecraftLauncherSnapshot
} from '../../../../../src/launcher/launcherSchemas.js';
import type { InstanceMetadata, InstanceMetadataPatch } from '../../../../../src/launcher/instanceMetadata.js';
import type { LocalCrashAnalysis, DiagnosticKind } from '../../../../../src/launcher/crashAnalyzer.js';
import type { PreLaunchHealthCheckResult } from '../../../../../src/launcher/preLaunchHealthCheck.js';
import type { LaunchProfile, LaunchProfileInput, LaunchProfilePatch } from '../../../../../src/launcher/launchProfileManager.js';
import type { LauncherUpdateCheckResult, LauncherUpdateDownloadState } from '../../../../../src/launcher/appUpdater.js';
import type { ConfigEditData, ConfigSaveResult } from '../../../../../src/launcher/configManager.js';
import type { DatapackEntry } from '../../../../../src/launcher/datapackManager.js';
import type { CommonGameOptions, CommonGameOptionsPatch } from '../../../../../src/launcher/gameOptionsManager.js';
import type { SyncCategory, SyncInstanceResult } from '../../../../../src/launcher/instanceSync.js';
import type { DiscoveredMinecraftRoot } from '../../../../../src/launcher/launcherDiscovery.js';
import type { LauncherConfigExportResult, LauncherConfigImportResult } from '../../../../../src/launcher/launcherConfigBackup.js';
import type { ModTogglePreset } from '../../../../../src/launcher/modPresetManager.js';
import type { DownloadSourceProbeResult } from '../../../../../src/launcher/networkSpeedTest.js';
import type { AccountSkinInfo } from '../../../../../src/launcher/playerSkinManager.js';
import type { LiveProcessMetrics } from '../../../../../src/launcher/processMetrics.js';
import type { MemorySuggestion } from '../../../../../src/launcher/runtimeAdvisor.js';
import type { SaveLevelDatPatch } from '../../../../../src/launcher/saveManager.js';
import type { ScreenshotEntry } from '../../../../../src/launcher/screenshotManager.js';
import type { FavoriteServer, ServerPingResult } from '../../../../../src/launcher/serverListManager.js';
import type { ClassifiedDropFile } from '../../../../../src/launcher/smartDropClassifier.js';
import type { LauncherStorageReport, StorageCleanResult, StorageCleanTarget } from '../../../../../src/launcher/storageManager.js';
import type { MultiplayerSnapshot } from '../../../../../src/multiplayer/stateMachine.js';
import type { MultiplayerIpcResult } from '../../../../../src/multiplayer/multiplayerSchemas.js';
import type { ServerAddress } from '../../../../../src/multiplayer/launchAddressAdapter.js';
import { createMockCraftDeckApi } from './mockLauncherApi.js';

export type NavTabId = 'home' | 'instances' | 'download' | 'multiplayer' | 'settings';

export type ModListEntry = {
  fileName: string;
  filePath: string;
  enabled: boolean;
  modId?: string;
  name?: string;
  chineseTitle?: string;
  chineseDescription?: string;
  mcmodUrl?: string;
  version?: string;
  guessedName?: string;
  guessedVersion?: string;
  metadata?: {
    mods?: Array<{ modId?: string; displayName?: string; version?: string }>;
  };
  sizeBytes: number;
};

export type PackEntry = {
  fileName: string;
  filePath: string;
  enabled: boolean;
  priority?: number;
  chineseTitle?: string;
  chineseDescription?: string;
  mcmodUrl?: string;
  type?: 'zip' | 'folder';
  isDirectory?: boolean;
  sizeBytes: number;
};

export type SaveEntry = {
  saveName: string;
  folderName?: string;
  savePath: string;
  levelName?: string;
  gameType?: number;
  hardcore?: boolean;
  allowCommands?: boolean;
  raining?: boolean;
  thundering?: boolean;
  seed?: string;
  versionName?: string;
  iconDataUrl?: string;
  lastModified?: string;
  lastPlayed?: string;
  sizeBytes: number;
};

export type TrashedModEntry = {
  trashFileName: string;
  originalFileName: string;
  trashedAt?: string;
  sizeBytes?: number;
};

export type ModUpdateCheckResponse = {
  identified: Array<{ fileName: string; projectId?: string; projectTitle: string; installedVersionId?: string; installedVersion: string }>;
  updates: Array<{
    fileName: string;
    enabled?: boolean;
    projectId: string;
    projectTitle: string;
    installedVersionId: string;
    installedVersion: string;
    latestVersion: string;
    latestVersionId: string;
  }>;
  unknownFileNames: string[];
};

export type DuplicateModGroupEntry = {
  normalizedName: string;
  files: string[];
};

export type ConfigFileEntry = {
  relativePath: string;
  filePath: string;
  extension: string;
  sizeBytes: number;
  modifiedAt: string;
  hasSensitiveFields: boolean;
};

export type ConfigPreviewEntry = ConfigFileEntry & {
  content: string;
  truncated: boolean;
};

export type LogSearchMatchEntry = {
  source: string;
  lineNumber: number;
  line: string;
};

export type LocalFileImportResult = {
  imported: string[];
  skipped: Array<{ fileName: string; reason: string }>;
};

export type UnwrappedMultiplayerApi = {
  getStatus: () => Promise<{ snapshot: MultiplayerSnapshot; serverAddress: ServerAddress | null }>;
  hostStart: (payload?: { lanPort?: number; hostPlayerName?: string }) => Promise<{ snapshot: MultiplayerSnapshot; inviteCode: string | null }>;
  hostContinue: (payload: { lanPort: number; hostPlayerName?: string }) => Promise<{ snapshot: MultiplayerSnapshot; inviteCode: string | null }>;
  hostStop: () => Promise<{ snapshot: MultiplayerSnapshot }>;
  joinStart: (payload: { inviteCode: string }) => Promise<{ snapshot: MultiplayerSnapshot; serverAddress: ServerAddress | null }>;
  joinStop: () => Promise<{ snapshot: MultiplayerSnapshot }>;
  inviteCopy: () => Promise<{ inviteCode: string }>;
  onEvent?: (cb: (snapshot: MultiplayerSnapshot) => void) => () => void;
};

/**
 * Frozen UI Contract for CraftDeck (and Opus 5.5 UI redesign).
 * Components consume this unified API regardless of running in Electron or standalone Vite browser preview.
 */
export interface CraftDeckApi {
  readonly isMock: boolean;
  windowControls: {
    isMaximized(): Promise<boolean>;
    minimize(): Promise<void>;
    toggleMaximize(): Promise<boolean>;
    close(): Promise<void>;
    onMaximizedChange?(cb: (maximized: boolean) => void): () => void;
  };
  dialogs: {
    selectDirectory(): Promise<string | null>;
    selectFile(filters?: Array<{ name: string; extensions: string[] }>): Promise<string | null>;
    selectSaveMrpack(suggestedName?: string): Promise<string | null>;
    selectSaveZip?(suggestedName?: string): Promise<string | null>;
    selectSaveBat?(suggestedName?: string): Promise<string | null>;
  };
  openExternalHttps(url: string): Promise<{ ok: boolean }>;
  getPathForFile?(file: File): string;
  settings: {
    read(): Promise<LauncherSettings>;
    save(next: LauncherSettings): Promise<LauncherSettings>;
  };
  defaults: FullLauncherApi['defaults'];
  configure: FullLauncherApi['configure'];
  accounts: {
    catalog(): Promise<LauncherAccountCatalog>;
    addOffline(req: { name: string }): Promise<LauncherAccountCatalog>;
    activate(req: { accountId: string }): Promise<LauncherAccountCatalog>;
    beginMicrosoft(): Promise<LauncherMicrosoftLoginStart>;
    completeMicrosoft(req: { attemptId: string }): Promise<LauncherAccountCatalog>;
    cancelLogin(req: { attemptId: string }): Promise<{ cancelled: boolean }>;
    discoverServer(req: { serverUrl: string }): Promise<{ serverUrl: string; serverName?: string }>;
    loginServer(req: { serverUrl: string; username: string; password: string; attemptId?: string }): Promise<LauncherYggdrasilLoginResult>;
    chooseProfile(req: { attemptId: string; profileId: string }): Promise<LauncherAccountCatalog>;
    refresh(req: { accountId: string }): Promise<LauncherAccountCatalog>;
    forget(req: { accountId: string }): Promise<LauncherAccountCatalog>;
  };
  games: {
    catalog(): Promise<GameVersionCatalog>;
    loaders(req: { minecraftVersion: string; loader: 'vanilla' | 'forge' | 'fabric' | 'quilt' | 'neoforge' }): Promise<LoaderVersionCatalog>;
    install(req: Parameters<FullLauncherApi['games']['install']>[0]): Promise<GameInstallationSnapshot>;
    snapshot(req?: { runId?: string }): Promise<GameInstallationSnapshot | undefined>;
    cancel(req: { runId: string }): Promise<GameInstallationSnapshot>;
    resume(req: { runId: string }): Promise<GameInstallationSnapshot>;
    adopt(req: { runId: string }): Promise<{ minecraftRoot: string; versionId: string; gameDir: string; javaPath: string }>;
    setGameDirectory(req: { minecraftRoot: string; versionId: string; gameDir: string }): Promise<{ gameDir: string }>;
  };
  content: {
    location(req: { minecraftRoot: string; versionId: string }): Promise<{
      gameDir: string;
      minecraftVersion: string;
      loader: string;
      isolationMode?: 'isolated' | 'shared' | 'custom';
    }>;
    search(req: ContentSearchRequest): Promise<ContentSearchResult>;
    project?(req: ContentProjectDetailRequest): Promise<ContentProjectDetail>;
    translate?(req: ContentTranslateRequest): Promise<ContentTranslateResult>;
    versions(req: ContentVersionsRequest): Promise<ContentVersion[]>;
    plan(req: ContentInstallRequest): Promise<ContentInstallPlan>;
    install(req: ContentInstallRequest): Promise<ContentTaskSnapshot>;
    snapshot(): Promise<ContentTaskSnapshot>;
    cancel(req: { runId: string }): Promise<ContentTaskSnapshot>;
    retry(req: { runId: string }): Promise<ContentTaskSnapshot>;
    installed(req: { gameDir: string }): Promise<InstalledContent[]>;
    updates(req: { gameDir: string }): Promise<Array<{ installed: InstalledContent; available: ContentVersion }>>;
    remove(req: { gameDir: string; provider: string; projectId: string; kind?: InstalledContent['kind']; worldName?: string }): Promise<InstalledContent[]>;
    inspectPack(req: { archivePath: string }): Promise<PackInspection>;
    importPack(req: PackImportRequest): Promise<ContentTaskSnapshot>;
    installPack(req: Parameters<FullLauncherApi['content']['installPack']>[0]): Promise<ContentTaskSnapshot>;
    packSnapshot(): Promise<ContentTaskSnapshot>;
    cancelPack(req: { runId: string }): Promise<ContentTaskSnapshot>;
    retryPack(req: { runId: string }): Promise<ContentTaskSnapshot>;
  };
  launcher: {
    scanVersions(payload?: { minecraftRoot?: string }): Promise<LauncherVersionInfo[]>;
    start(payload?: { minecraftRoot?: string; javaPath?: string; versionId?: string; serverHost?: string; serverPort?: number; worldName?: string }): Promise<{ started: boolean; reason?: string }>;
    stop(): Promise<{ stopped: boolean; status: MinecraftLauncherSnapshot['status'] }>;
    status(): Promise<MinecraftLauncherSnapshot>;
    onState(cb: (snapshot: MinecraftLauncherSnapshot) => void): () => void;
    scanJava(payload?: { forceRefresh?: boolean }): Promise<JavaRuntimeInfo[]>;
    installJava?(payload: { major: 8 | 17 | 21 }): Promise<{ major: number; javaPath: string; releaseName: string }>;
    checkJavaVersion(payload: { javaPath: string }): Promise<JavaVersionInfo>;
    healthCheck(payload?: { minecraftRoot?: string; javaPath?: string; versionId?: string }): Promise<PreLaunchHealthCheckResult>;
    openInstanceGameDirectory(payload?: { minecraftRoot?: string; versionId?: string }): Promise<string>;
    openInstanceContentDir(payload?: { minecraftRoot?: string; versionId?: string; kind?: string }): Promise<string>;
    tailLatestLog(payload: { minecraftRoot: string; versionId: string }): Promise<string[]>;
    getLiveLogs?(): Promise<string[]>;
    onLogLine?(cb: (line: string) => void): () => void;
    searchLogs?(payload: { minecraftRoot: string; versionId: string; query: string; limit?: number }): Promise<LogSearchMatchEntry[]>;
    listCrashReports(payload: { minecraftRoot: string; versionId: string }): Promise<Array<{ fileName: string; filePath: string; modifiedAt: string }>>;
    analyzeCrash(payload?: { minecraftRoot?: string; versionId?: string; kind?: DiagnosticKind; fileName?: string }): Promise<LocalCrashAnalysis>;
    exportDiagnostics?(payload: { minecraftRoot: string; versionId: string }): Promise<{ packagePath: string; fileName: string; includedFiles: string[] }>;
    discoverRoots?(payload?: { currentRoot?: string }): Promise<DiscoveredMinecraftRoot[]>;
    recommendMemory?(payload?: { isModpack?: boolean; modCount?: number }): Promise<MemorySuggestion>;
    speedTest?(): Promise<DownloadSourceProbeResult[]>;
    exportConfigBundle?(payload: { outputPath: string }): Promise<LauncherConfigExportResult>;
    importConfigBundle?(payload: { bundlePath: string }): Promise<LauncherConfigImportResult>;
    classifyDropFiles?(payload: { filePaths: string[] }): Promise<ClassifiedDropFile[]>;
    processStats?(): Promise<LiveProcessMetrics | null>;
    openGraphicsSettings?(payload?: { javaPath?: string }): Promise<{ opened: boolean; copiedJavaPath: boolean }>;
  };
  instances: {
    readMetadata(): Promise<{ instances: Record<string, InstanceMetadata> }>;
    updateMetadata(payload: { versionId: string; patch: InstanceMetadataPatch }): Promise<{ instances: Record<string, InstanceMetadata> }>;
    copy(payload: { minecraftRoot: string; sourceVersionId: string; newVersionId: string; displayName?: string }): Promise<unknown>;
    trash(payload: { minecraftRoot: string; versionId: string; confirm: boolean }): Promise<unknown>;
    backup(payload: { minecraftRoot: string; versionId: string }): Promise<{ backupPath: string }>;
    restore(payload: { minecraftRoot: string; backupPath: string; restoreVersionId?: string; overwrite?: boolean }): Promise<unknown>;
    exportMrpack(payload: {
      minecraftRoot: string;
      versionId: string;
      outputPath: string;
      name?: string;
      version?: string;
      bundleAllOverrides?: boolean;
      includeOptions?: boolean;
    }): Promise<{ outputPath: string; downloadFiles?: number; overrideFiles?: number }>;
    importLocalFiles?(payload: { minecraftRoot: string; versionId: string; kind: 'mods' | 'resourcepacks' | 'shaderpacks'; filePaths: string[] }): Promise<LocalFileImportResult>;
    syncAssets?(payload: {
      minecraftRoot: string;
      sourceVersionId: string;
      targetVersionId: string;
      categories: SyncCategory[];
      overwriteExisting?: boolean;
    }): Promise<SyncInstanceResult>;
    optionsTemplateStatus?(): Promise<{ exists: boolean; updatedAt?: string; sizeBytes?: number }>;
    saveOptionsTemplate?(payload: { minecraftRoot: string; versionId: string }): Promise<{ saved: boolean; templatePath: string; sizeBytes: number }>;
    applyOptionsTemplate?(payload: { minecraftRoot: string; versionId: string; overwrite?: boolean }): Promise<{ applied: boolean; reason?: string }>;
    listMods(payload: { minecraftRoot: string; versionId: string }): Promise<{ mods: ModListEntry[]; duplicates: DuplicateModGroupEntry[] }>;
    toggleMod(payload: { minecraftRoot: string; versionId: string; fileName: string; enabled: boolean }): Promise<unknown>;
    trashMod(payload: { minecraftRoot: string; versionId: string; fileName: string }): Promise<unknown>;
    restoreMod?(payload: { minecraftRoot: string; versionId: string; trashFileName: string; fileName: string }): Promise<unknown>;
    listTrashedMods?(payload: { minecraftRoot: string; versionId: string }): Promise<TrashedModEntry[]>;
    checkModUpdates?(payload: { minecraftRoot: string; versionId: string }): Promise<ModUpdateCheckResponse>;
    listModPresets?(payload: { minecraftRoot: string; versionId: string }): Promise<ModTogglePreset[]>;
    saveModPreset?(payload: { minecraftRoot: string; versionId: string; name: string; enabledFiles: string[] }): Promise<ModTogglePreset[]>;
    deleteModPreset?(payload: { minecraftRoot: string; versionId: string; presetId: string }): Promise<ModTogglePreset[]>;
    listResourcePacks(payload: { minecraftRoot: string; versionId: string }): Promise<PackEntry[]>;
    toggleResourcePack(payload: { minecraftRoot: string; versionId: string; fileName: string; enabled: boolean }): Promise<unknown>;
    reorderResourcePack?(payload: { minecraftRoot: string; versionId: string; fileName: string; direction: 'up' | 'down' }): Promise<unknown>;
    listShaderPacks(payload: { minecraftRoot: string; versionId: string }): Promise<PackEntry[]>;
    toggleShaderPack(payload: { minecraftRoot: string; versionId: string; fileName: string; enabled: boolean }): Promise<unknown>;
    listConfigs?(payload: { minecraftRoot: string; versionId: string }): Promise<ConfigFileEntry[]>;
    previewConfig?(payload: { minecraftRoot: string; versionId: string; relativePath: string }): Promise<ConfigPreviewEntry>;
    readConfigForEdit?(payload: { minecraftRoot: string; versionId: string; relativePath: string }): Promise<ConfigEditData>;
    saveConfig?(payload: { minecraftRoot: string; versionId: string; relativePath: string; content: string }): Promise<ConfigSaveResult>;
    backupConfig?(payload: { minecraftRoot: string; versionId: string; relativePath: string }): Promise<{ relativePath: string; backupPath: string }>;
    readGameOptions?(payload: { minecraftRoot: string; versionId: string }): Promise<CommonGameOptions>;
    saveGameOptions?(payload: { minecraftRoot: string; versionId: string; patch: CommonGameOptionsPatch }): Promise<CommonGameOptions>;
    ensureChineseLanguage?(payload: { minecraftRoot: string; versionId: string }): Promise<{ applied: boolean; lang: string }>;
    readAllCovers?(payload: { versionIds: string[] }): Promise<Record<string, string>>;
    setCover?(payload: { versionId: string; sourceImagePath: string }): Promise<{ coverPath: string; dataUrl: string }>;
    setCoverFromScreenshot?(payload: { minecraftRoot: string; versionId: string; fileName: string }): Promise<{ coverPath: string; dataUrl: string }>;
    clearCover?(payload: { versionId: string }): Promise<{ cleared: boolean }>;
    listSaves(payload: { minecraftRoot: string; versionId: string }): Promise<SaveEntry[]>;
    copySave?(payload: { minecraftRoot: string; versionId: string; saveName: string; newSaveName: string }): Promise<{ saveName: string; savePath: string }>;
    trashSave?(payload: { minecraftRoot: string; versionId: string; saveName: string; confirm: boolean }): Promise<{ saveName: string; trashPath: string }>;
    backupSave(payload: { minecraftRoot: string; versionId: string; saveName: string }): Promise<{ backupPath: string }>;
    restoreSave?(payload: { minecraftRoot: string; versionId: string; backupPath: string; restoreSaveName?: string; overwrite?: boolean }): Promise<{ saveName: string; savePath: string }>;
    importWorldZip?(payload: { minecraftRoot: string; versionId: string; zipPath: string; worldName?: string }): Promise<{ saveName: string; savePath: string }>;
    exportWorldZip?(payload: { minecraftRoot: string; versionId: string; saveName: string; outputPath: string }): Promise<{ outputPath: string; fileCount: number; sizeBytes: number }>;
    updateSaveLevelDat?(payload: { minecraftRoot: string; versionId: string; saveName: string; patch: SaveLevelDatPatch }): Promise<{ backupPath: string }>;
    listDatapacks?(payload: { minecraftRoot: string; versionId: string; saveName: string }): Promise<DatapackEntry[]>;
    toggleDatapack?(payload: { minecraftRoot: string; versionId: string; saveName: string; fileName: string; enabled: boolean }): Promise<unknown>;
    trashDatapack?(payload: { minecraftRoot: string; versionId: string; saveName: string; fileName: string }): Promise<unknown>;
    importLocalDatapack?(payload: { minecraftRoot: string; versionId: string; saveName: string; filePath: string }): Promise<{ fileName: string; destPath: string }>;
    exportBat?(payload: { minecraftRoot: string; versionId: string; outputPath: string }): Promise<{ outputPath: string; missingCount: number }>;
    listScreenshots?(payload: { minecraftRoot: string; versionId: string }): Promise<ScreenshotEntry[]>;
    readScreenshot?(payload: { minecraftRoot: string; versionId: string; fileName: string; thumbnail?: boolean }): Promise<{ fileName: string; dataUrl: string; sizeBytes: number }>;
    copyScreenshot?(payload: { minecraftRoot: string; versionId: string; fileName: string }): Promise<{ copied: boolean }>;
    revealScreenshot?(payload: { minecraftRoot: string; versionId: string; fileName: string }): Promise<{ revealed: boolean }>;
    trashScreenshot?(payload: { minecraftRoot: string; versionId: string; fileName: string }): Promise<{ fileName: string; trashPath: string }>;
    shortcutSupport(): Promise<{ supported: boolean }>;
    createShortcut(payload: { instanceId: string; displayName?: string }): Promise<{ ok: boolean; shortcutPath?: string; reason?: string }>;
    startupSelection?(): Promise<{ instanceId: string | null }>;
    onShortcutSelection?(cb: (payload: { instanceId: string }) => void): () => void;
  };
  profiles: {
    list(): Promise<{ profiles: LaunchProfile[]; defaultProfileId?: string }>;
    create(payload: LaunchProfileInput): Promise<unknown>;
    update(payload: { id: string; patch: LaunchProfilePatch }): Promise<unknown>;
    apply(payload: { id: string }): Promise<unknown>;
  };
  repair: {
    readSources(): Promise<DownloadSourceSettings>;
    saveSources(payload: DownloadSourceSettings): Promise<DownloadSourceSettings>;
    plan(payload: { minecraftRoot: string; versionId: string }): Promise<RepairPlan>;
    start(payload: { minecraftRoot: string; versionId: string; confirm: boolean }): Promise<RepairRunOperationResult>;
    pause?(payload: { runId: string }): Promise<RepairRunOperationResult>;
    resume?(payload: { runId: string }): Promise<RepairRunOperationResult>;
    retry?(payload: { runId: string }): Promise<RepairRunOperationResult>;
    snapshot(): Promise<DownloadQueueSnapshot>;
    cancelNow(payload: { runId: string }): Promise<RepairRunOperationResult>;
    onProgress(cb: (snapshot: DownloadQueueSnapshot) => void): () => void;
  };
  multiplayer: UnwrappedMultiplayerApi;
  servers?: {
    list(): Promise<FavoriteServer[]>;
    upsert(payload: { id?: string; name: string; address: string; preferredVersionId?: string }): Promise<FavoriteServer[]>;
    remove(payload: { id: string }): Promise<FavoriteServer[]>;
    ping(payload: { host: string; port?: number }): Promise<ServerPingResult>;
    importFromInstance?(payload: { minecraftRoot: string; versionId: string }): Promise<{ importedCount: number; foundCount: number; servers: FavoriteServer[] }>;
    syncToInstance?(payload: { minecraftRoot: string; versionId: string }): Promise<{ addedCount: number; totalCount: number; serversDatPath: string }>;
  };
  skins?: {
    get(payload: { accountId: string }): Promise<AccountSkinInfo>;
    setOffline(payload: { accountId: string; sourcePngPath: string }): Promise<AccountSkinInfo>;
    clearOffline(payload: { accountId: string }): Promise<{ cleared: boolean }>;
    applyOfflinePack(payload: { minecraftRoot: string; versionId: string; accountId: string; playerName: string }): Promise<{ packFileName: string; packPath: string }>;
  };
  updater?: {
    check(payload?: { repoSlug?: string }): Promise<LauncherUpdateCheckResult>;
    status?(): Promise<LauncherUpdateDownloadState>;
    download?(): Promise<LauncherUpdateDownloadState>;
    cancel?(): Promise<LauncherUpdateDownloadState>;
    install?(): Promise<{ launched: boolean; filePath: string }>;
    onProgress?(cb: (state: LauncherUpdateDownloadState) => void): () => void;
  };
  storage?: {
    analyze(payload?: { minecraftRoot?: string }): Promise<LauncherStorageReport>;
    clean(payload: { minecraftRoot?: string; target: StorageCleanTarget }): Promise<StorageCleanResult>;
  };
  voice?: {
    setHotkey(payload: { enabled: boolean; accelerator?: string }): Promise<{ registered: boolean; accelerator: string }>;
    updateOverlay(payload: { visible: boolean; speakers: Array<{ name: string; speaking: boolean; muted: boolean }> }): Promise<{ visible: boolean }>;
    fetchRelayIce?(payload: { signalingUrl: string }): Promise<{ iceServers: Array<{ urls: string[]; username?: string; credential?: string }> }>;
    onToggleMute(cb: () => void): () => void;
  };
}

function unwrapMp<T>(res: MultiplayerIpcResult<T>): T {
  if (!res || typeof res !== 'object' || !res.ok) {
    const fail = res as { code?: string; message?: string } | undefined;
    const err = new Error(fail?.message || '联机操作失败') as Error & { code?: string };
    err.code = fail?.code || 'OPERATION_FAILED';
    throw err;
  }
  return res;
}

function unwrapIpcEnvelope<T>(res: { ok: true; data: T } | { ok: false; error: { message: string } }): T {
  if (!res.ok) throw new Error(res.error.message);
  return res.data;
}

declare global {
  interface Window {
    craftdeckApi?: Record<string, any>;
  }
}

let cachedApi: CraftDeckApi | undefined;

export function getCraftDeckApi(): CraftDeckApi {
  if (cachedApi) return cachedApi;
  const raw = typeof window !== 'undefined' ? window.craftdeckApi : undefined;
  if (!raw) {
    cachedApi = createMockCraftDeckApi();
    return cachedApi;
  }
  cachedApi = {
    isMock: false,
    windowControls: raw.windowControls,
    dialogs: raw.dialogs,
    openExternalHttps: raw.openExternalHttps,
    getPathForFile: raw.getPathForFile,
    settings: raw.settings,
    defaults: raw.defaults,
    configure: raw.configure,
    accounts: raw.accounts,
    games: raw.games,
    content: raw.content,
    launcher: raw.launcher,
    instances: raw.instances,
    profiles: {
      list: async () => unwrapIpcEnvelope(await raw.profiles.list()),
      create: async (p) => unwrapIpcEnvelope(await raw.profiles.create(p)),
      update: async (p) => unwrapIpcEnvelope(await raw.profiles.update(p)),
      apply: async (p) => unwrapIpcEnvelope(await raw.profiles.apply(p))
    },
    repair: raw.repair,
    multiplayer: {
      getStatus: async () => unwrapMp(await raw.multiplayer.getStatus()),
      hostStart: async (p) => unwrapMp(await raw.multiplayer.hostStart(p)),
      hostContinue: async (p) => unwrapMp(await raw.multiplayer.hostContinue(p)),
      hostStop: async () => unwrapMp(await raw.multiplayer.hostStop()),
      joinStart: async (p) => unwrapMp(await raw.multiplayer.joinStart(p)),
      joinStop: async () => unwrapMp(await raw.multiplayer.joinStop()),
      inviteCopy: async () => unwrapMp(await raw.multiplayer.inviteCopy()),
      onEvent: raw.multiplayer.onEvent
    },
    servers: raw.servers,
    skins: raw.skins,
    updater: raw.updater,
    storage: raw.storage,
    voice: raw.voice
  };
  return cachedApi;
}
