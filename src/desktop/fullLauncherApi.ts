import type {
  LauncherAccountCatalog,
  LauncherMicrosoftLoginStart,
  LauncherYggdrasilLoginResult
} from './launcherAccountSchemas.js';
import type {
  GameInstallationRequest,
  GameInstallationSnapshot,
  GameVersionCatalog,
  LoaderVersionCatalog
} from './gameInstallationSchemas.js';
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
} from './launcherContentSchemas.js';
import type { LauncherIntegrationStatus } from '../launcher/launcherIntegrations.js';

export type LauncherDefaults = LauncherIntegrationStatus & {
  minecraftRoot: string;
  accountsLocked: boolean;
};

export type RemotePackRequest = Omit<PackImportRequest, 'archivePath'> & {
  provider: 'modrinth' | 'curseforge';
  projectId: string;
  versionId: string;
};

/** Public CraftDeck renderer launcher contract. Private credentials/tokens are never exposed here. */
export type FullLauncherApi = {
  defaults(): Promise<LauncherDefaults>;
  configure(request: { microsoftClientId?: string; curseForgeApiKey?: string | null }): Promise<LauncherDefaults>;
  accounts: {
    catalog(): Promise<LauncherAccountCatalog>;
    addOffline(request: { name: string }): Promise<LauncherAccountCatalog>;
    activate(request: { accountId: string }): Promise<LauncherAccountCatalog>;
    beginMicrosoft(): Promise<LauncherMicrosoftLoginStart>;
    completeMicrosoft(request: { attemptId: string }): Promise<LauncherAccountCatalog>;
    cancelLogin(request: { attemptId: string }): Promise<{ cancelled: boolean }>;
    discoverServer(request: { serverUrl: string }): Promise<{ serverUrl: string; serverName?: string }>;
    loginServer(request: {
      serverUrl: string;
      username: string;
      password: string;
      attemptId?: string;
    }): Promise<LauncherYggdrasilLoginResult>;
    chooseProfile(request: { attemptId: string; profileId: string }): Promise<LauncherAccountCatalog>;
    refresh(request: { accountId: string }): Promise<LauncherAccountCatalog>;
    forget(request: { accountId: string }): Promise<LauncherAccountCatalog>;
  };
  games: {
    catalog(): Promise<GameVersionCatalog>;
    loaders(request: {
      minecraftVersion: string;
      loader: 'vanilla' | 'forge' | 'fabric' | 'quilt' | 'neoforge';
    }): Promise<LoaderVersionCatalog>;
    install(request: GameInstallationRequest): Promise<GameInstallationSnapshot>;
    snapshot(request?: { runId?: string }): Promise<GameInstallationSnapshot | undefined>;
    cancel(request: { runId: string }): Promise<GameInstallationSnapshot>;
    resume(request: { runId: string }): Promise<GameInstallationSnapshot>;
    adopt(request: { runId: string }): Promise<{
      minecraftRoot: string;
      versionId: string;
      gameDir: string;
      javaPath: string;
    }>;
    setGameDirectory(request: {
      minecraftRoot: string;
      versionId: string;
      gameDir: string;
    }): Promise<{ gameDir: string }>;
  };
  content: {
    location(request: { minecraftRoot: string; versionId: string }): Promise<{
      gameDir: string;
      minecraftVersion: string;
      loader: 'vanilla' | 'forge' | 'fabric' | 'quilt' | 'neoforge';
      isolationMode: 'isolated' | 'shared' | 'custom';
    }>;
    search(request: ContentSearchRequest): Promise<ContentSearchResult>;
    project(request: ContentProjectDetailRequest): Promise<ContentProjectDetail>;
    translate(request: ContentTranslateRequest): Promise<ContentTranslateResult>;
    versions(request: ContentVersionsRequest): Promise<ContentVersion[]>;
    plan(request: ContentInstallRequest): Promise<ContentInstallPlan>;
    install(request: ContentInstallRequest): Promise<ContentTaskSnapshot>;
    snapshot(): Promise<ContentTaskSnapshot>;
    cancel(request: { runId: string }): Promise<ContentTaskSnapshot>;
    retry(request: { runId: string }): Promise<ContentTaskSnapshot>;
    installed(request: { gameDir: string }): Promise<InstalledContent[]>;
    updates(request: { gameDir: string }): Promise<Array<{ installed: InstalledContent; available: ContentVersion }>>;
    remove(request: {
      gameDir: string;
      provider: string;
      projectId: string;
      kind?: InstalledContent['kind'];
      worldName?: string;
    }): Promise<InstalledContent[]>;
    inspectPack(request: { archivePath: string }): Promise<PackInspection>;
    importPack(request: PackImportRequest): Promise<ContentTaskSnapshot>;
    installPack(request: RemotePackRequest): Promise<ContentTaskSnapshot>;
    packSnapshot(): Promise<ContentTaskSnapshot>;
    cancelPack(request: { runId: string }): Promise<ContentTaskSnapshot>;
    retryPack(request: { runId: string }): Promise<ContentTaskSnapshot>;
  };
};
