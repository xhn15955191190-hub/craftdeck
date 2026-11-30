import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { FULL_LAUNCHER_CHANNELS as C } from '../../../../src/desktop/fullLauncherChannels.js';
import {
  launcherAccountIdRequestSchema,
  launcherAccountAttemptRequestSchema,
  launcherOfflineAccountRequestSchema,
  launcherYggdrasilLoginRequestSchema,
  launcherYggdrasilProfileRequestSchema,
  LauncherAccountError
} from '../../../../src/desktop/launcherAccountSchemas.js';
import {
  gameInstallationRequestSchema,
  gameInstallationLoaderSchema
} from '../../../../src/desktop/gameInstallationSchemas.js';
import {
  contentKindSchema,
  contentProjectDetailSchema,
  contentProviderSchema,
  contentSearchSchema,
  contentTranslateSchema,
  contentVersionsSchema,
  type ContentTaskSnapshot
} from '../../../../src/desktop/launcherContentSchemas.js';
import type { RemotePackRequest } from '../../../../src/desktop/fullLauncherApi.js';
import type { FullLauncherService } from '../../../../src/launcher/fullLauncherService.js';
import { launcherIntegrationPatchSchema } from '../../../../src/launcher/launcherIntegrations.js';
import { ContentError } from '../../../../src/launcher/content/contentHttp.js';
import { GameInstallationError } from '../../../../src/launcher/installation/installationFiles.js';
import { inspectPackArchive } from '../../../../src/launcher/content/packArchive.js';
import { packImportRequestSchema } from '../../../../src/launcher/content/packCoordinator.js';
import { launcherInstanceIdSchema } from '../../../../src/launcher/launcherInstanceSchemas.js';

type Service = Pick<
  FullLauncherService,
  | 'initialize'
  | 'defaults'
  | 'integrations'
  | 'accounts'
  | 'games'
  | 'provider'
  | 'content'
  | 'packs'
  | 'withAccountMutation'
  | 'withResourceMutation'
  | 'adoptInstallation'
  | 'setGameDirectory'
  | 'syncOfflineAuthFallbackIfNeeded'
> & {
  installRemotePack(request: RemotePackRequest): Promise<ContentTaskSnapshot>;
  resolveContentLocation(request: { minecraftRoot: string; versionId: string }): Promise<{
    gameDir: string;
    minecraftVersion: string;
    loader: 'vanilla' | 'forge' | 'fabric' | 'quilt' | 'neoforge';
    isolationMode: 'isolated' | 'shared' | 'custom';
  }>;
};

export type FullLauncherIpcContext = {
  fullLauncher: Service;
  requireTrustedMainWindowFrame(event: IpcMainInvokeEvent): void;
};

const directory = z.string().min(1).max(2048);
const identifier = z.string().min(1).max(160).regex(/^[A-Za-z0-9_.+-]+$/);
const runRequest = z.object({ runId: z.string().uuid() }).strict();
const locationRequest = z.object({ minecraftRoot: directory, versionId: launcherInstanceIdSchema }).strict();
const gameDirectoryRequest = z.object({ gameDir: directory }).strict();
const contentManualFileSchema = z.object({
  fileName: z.string().min(1).max(255),
  localPath: z.string().min(1).max(2048)
}).strict();
const contentInstallRequest = z.object({
  gameDir: directory,
  provider: contentProviderSchema,
  projectId: identifier,
  versionId: identifier,
  minecraftVersion: z.string().min(1).max(100).regex(/^[A-Za-z0-9_.+-]+$/),
  loader: gameInstallationLoaderSchema,
  kind: z.enum(['mod', 'resourcepack', 'shader', 'datapack']),
  worldName: z.string().min(1).max(120).regex(/^[^/\\:*?"<>|]+$/).optional(),
  adoptFileName: z.string().min(1).max(255).regex(/^[^/\\]+$/).optional(),
  adoptVersionId: identifier.optional(),
  downloadPageUrl: z.string().url().max(2000).optional(),
  manualFiles: z.array(contentManualFileSchema).max(64).optional()
}).strict();
const remotePackRequest = packImportRequestSchema.omit({ archivePath: true }).extend({
  provider: contentProviderSchema,
  projectId: identifier,
  versionId: identifier
}).strict();

export function registerFullLauncherIpc(ctx: FullLauncherIpcContext): void {
  const service = ctx.fullLauncher;
  function handle<S extends z.ZodTypeAny>(channel: string, schema: S, operation: (request: z.output<S>) => unknown) {
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      try {
        ctx.requireTrustedMainWindowFrame(event);
      } catch {
        throw new Error('launcher_untrusted_sender');
      }
      if (args.length > 1) throw new Error('launcher_invalid_request');
      const request = schema.safeParse(args[0]);
      if (!request.success) throw new Error('launcher_invalid_request');
      try {
        return await operation(request.data);
      } catch (error) {
        if (error instanceof LauncherAccountError) throw new Error(error.code);
        if ((error instanceof ContentError || error instanceof GameInstallationError)
          && /^[a-z][a-z0-9_]{1,100}$/.test(error.code)) {
          throw new Error(error.code);
        }
        throw new Error('launcher_operation_failed');
      }
    });
  }

  const read = async <T>(operation: () => T | Promise<T>): Promise<T> => {
    await service.initialize();
    return operation();
  };
  const account = <T>(operation: () => Promise<T>) => service.withAccountMutation(operation);
  const resource = <T>(operation: () => Promise<T>) => service.withResourceMutation(operation);

  handle(C.defaults, z.undefined(), () => service.defaults());
  handle(C.configure, launcherIntegrationPatchSchema, (request) => account(async () => {
    await service.integrations.configure(request);
    return service.defaults();
  }));
  handle(C.accounts.catalog, z.undefined(), () => read(() => service.accounts.getCatalog()));
  handle(C.accounts.addOffline, launcherOfflineAccountRequestSchema, (request) => account(() => service.accounts.addOffline(request)));
  handle(C.accounts.activate, launcherAccountIdRequestSchema, (request) => account(() => service.accounts.setActive(request)));
  handle(C.accounts.beginMicrosoft, z.undefined(), () => account(() => service.accounts.beginMicrosoftLogin()));
  handle(C.accounts.completeMicrosoft, launcherAccountAttemptRequestSchema, (request) => account(() => service.accounts.completeMicrosoftLogin(request)));
  handle(C.accounts.cancelLogin, launcherAccountAttemptRequestSchema, (request) => service.accounts.cancelLogin(request));
  handle(C.accounts.discoverServer, z.object({ serverUrl: directory }).strict(), (request) => read(() => service.accounts.discoverYggdrasil(request.serverUrl)));
  handle(C.accounts.loginServer, launcherYggdrasilLoginRequestSchema, (request) => account(() => service.accounts.loginYggdrasil(request)));
  handle(C.accounts.chooseProfile, launcherYggdrasilProfileRequestSchema, (request) => account(() => service.accounts.selectYggdrasilProfile(request)));
  handle(C.accounts.refresh, launcherAccountIdRequestSchema, (request) => account(() => service.accounts.refresh(request)));
  handle(C.accounts.forget, launcherAccountIdRequestSchema, (request) => account(async () => {
    const catalog = await service.accounts.forget(request);
    await service.syncOfflineAuthFallbackIfNeeded();
    return catalog;
  }));

  handle(C.games.catalog, z.undefined(), () => read(() => service.games.listMinecraftVersions()));
  handle(C.games.loaders, z.object({ minecraftVersion: identifier, loader: gameInstallationLoaderSchema }).strict(),
    (request) => read(() => service.games.listLoaderVersions(request.minecraftVersion, request.loader)));
  handle(C.games.install, gameInstallationRequestSchema, (request) => resource(() => service.games.start(request)));
  handle(C.games.snapshot, z.object({ runId: z.string().uuid().optional() }).strict().optional(),
    (request) => read(() => service.games.getSnapshot(request?.runId)));
  handle(C.games.cancel, runRequest, (request) => read(() => service.games.cancel(request.runId)));
  handle(C.games.resume, runRequest, (request) => resource(() => service.games.resume(request.runId)));
  handle(C.games.adopt, runRequest, (request) => resource(() => service.adoptInstallation(request.runId)));
  handle(C.games.setGameDirectory, locationRequest.extend({ gameDir: directory }).strict(),
    (request) => service.setGameDirectory(request));

  handle(C.content.location, locationRequest, (request) => read(() => service.resolveContentLocation(request)));
  handle(C.content.search, contentSearchSchema, (request) => read(() => service.provider.search(request)));
  handle(C.content.project, contentProjectDetailSchema, (request) => read(() => service.provider.projectDetail(request)));
  handle(C.content.translate, contentTranslateSchema, (request) => read(() => service.provider.translateDetail(request)));
  handle(C.content.versions, contentVersionsSchema, (request) => read(() => service.provider.versions(request)));
  handle(C.content.plan, contentInstallRequest, (request) => read(() => service.content.plan(request)));
  handle(C.content.install, contentInstallRequest, (request) => resource(() => service.content.start(request)));
  handle(C.content.snapshot, z.undefined(), () => read(() => service.content.getSnapshot()));
  handle(C.content.cancel, runRequest, (request) => read(() => service.content.cancel(request.runId)));
  handle(C.content.retry, runRequest, (request) => resource(() => service.content.retry(request.runId)));
  handle(C.content.installed, gameDirectoryRequest, (request) => read(() => service.content.installed(request.gameDir)));
  handle(C.content.updates, gameDirectoryRequest, (request) => read(() => service.content.updates(request.gameDir)));
  handle(C.content.remove, gameDirectoryRequest.extend({
    provider: contentProviderSchema,
    projectId: identifier,
    kind: contentKindSchema.exclude(['modpack']).optional(),
    worldName: z.string().min(1).max(120).regex(/^[^/\\:*?"<>|]+$/).optional()
  }).strict(), (request) => resource(() => service.content.remove(request.gameDir, request.provider, request.projectId, {
    kind: request.kind,
    worldName: request.worldName
  })));
  handle(C.content.inspectPack, z.object({ archivePath: directory }).strict(),
    (request) => read(() => inspectPackArchive(request.archivePath)));
  handle(C.content.importPack, packImportRequestSchema, (request) => resource(() => service.packs.start(request)));
  handle(C.content.installPack, remotePackRequest, (request) => resource(() => service.installRemotePack(request)));
  handle(C.content.packSnapshot, z.undefined(), () => read(() => service.packs.getSnapshot()));
  handle(C.content.cancelPack, runRequest, (request) => read(() => service.packs.cancel(request.runId)));
  handle(C.content.retryPack, runRequest, (request) => resource(() => service.packs.retry(request.runId)));
}
