import type { LauncherSettings, LauncherVersionInfo } from '../../../../../src/launcher/launcherSchemas.js';
import type { MultiplayerSnapshot } from '../../../../../src/multiplayer/stateMachine.js';
import type { CraftDeckApi } from './launcherApi.js';

function makeVersionPaths(base: string) {
  return {
    mods: `${base}\\mods`,
    config: `${base}\\config`,
    kubejs: `${base}\\kubejs`,
    resourcepacks: `${base}\\resourcepacks`,
    saves: `${base}\\saves`,
    logs: `${base}\\logs`,
    latestLog: `${base}\\logs\\latest.log`,
    crashReports: `${base}\\crash-reports`
  };
}

export function createMockCraftDeckApi(): CraftDeckApi {
  let settings: LauncherSettings = {
    downloadSourceMode: 'auto',
    allowTemurinGithubProxies: false,
    enableMultiplayer: false,
    theme: 'light',
    minecraftRoot: 'C:\\Games\\CraftDeck\\.minecraft',
    javaPath: 'C:\\Program Files\\Eclipse Adoptium\\jdk-21.0.5\\bin\\javaw.exe',
    playerName: 'Alex',
    maxMemoryMb: 4096,
    minMemoryMb: 512,
    extraJvmArgs: '',
    gameWindowWidth: 1280,
    gameWindowHeight: 720,
    selectedVersionId: 'Fabric 1.20.1',
    authMode: 'offline'
  };

  let instances: LauncherVersionInfo[] = [
    {
      versionId: 'Fabric 1.20.1',
      versionName: 'Fabric 1.20.1',
      versionPath: 'C:\\Games\\CraftDeck\\.minecraft\\versions\\Fabric 1.20.1',
      jsonPath: 'C:\\Games\\CraftDeck\\.minecraft\\versions\\Fabric 1.20.1\\Fabric 1.20.1.json',
      minecraftVersion: '1.20.1',
      loaderType: 'fabric',
      mainClass: 'net.fabricmc.loader.impl.launch.knot.KnotClient',
      isModpack: false,
      isLaunchable: true,
      missing: [],
      hasMods: true,
      hasConfig: true,
      hasKubejs: false,
      hasResourcepacks: true,
      hasSaves: true,
      hasLogs: true,
      paths: makeVersionPaths('C:\\Games\\CraftDeck\\.minecraft\\versions\\Fabric 1.20.1')
    },
    {
      versionId: '1.21.4',
      versionName: '1.21.4 Vanilla',
      versionPath: 'C:\\Games\\CraftDeck\\.minecraft\\versions\\1.21.4',
      jsonPath: 'C:\\Games\\CraftDeck\\.minecraft\\versions\\1.21.4\\1.21.4.json',
      minecraftVersion: '1.21.4',
      loaderType: 'vanilla',
      mainClass: 'net.minecraft.client.main.Main',
      isModpack: false,
      isLaunchable: true,
      missing: [],
      hasMods: false,
      hasConfig: false,
      hasKubejs: false,
      hasResourcepacks: true,
      hasSaves: true,
      hasLogs: true,
      paths: makeVersionPaths('C:\\Games\\CraftDeck\\.minecraft')
    }
  ];

  let mpSnapshot: MultiplayerSnapshot = {
    phase: 'idle',
    role: 'none',
    kernelId: 'mock'
  };

  const idleTask = (status: 'idle' | 'canceled' | 'ready' = 'idle') => ({
    status,
    message: '',
    completed: 0,
    total: 0,
    downloadedBytes: 0
  });

  const sampleCatalog = () => ({
    accounts: [
      {
        id: '00000000-0000-4000-8000-000000000001',
        provider: 'offline' as const,
        profile: { id: '00000000-0000-4000-8000-000000000002', name: settings.playerName },
        status: 'ready' as const,
        updatedAt: new Date().toISOString()
      }
    ],
    activeAccountId: '00000000-0000-4000-8000-000000000001',
    microsoft: { state: 'needs_configuration' as const }
  });

  return {
    isMock: true,
    windowControls: {
      isMaximized: async () => false,
      minimize: async () => undefined,
      toggleMaximize: async () => false,
      close: async () => undefined
    },
    dialogs: {
      selectDirectory: async () => settings.minecraftRoot,
      selectFile: async () => null,
      selectSaveMrpack: async (name) => `C:\\Users\\Demo\\Desktop\\${name || 'modpack'}.mrpack`
    },
    openExternalHttps: async () => ({ ok: true }),
    settings: {
      read: async () => ({ ...settings }),
      save: async (next) => {
        settings = { ...next };
        if (!settings.enableMultiplayer) {
          mpSnapshot = { phase: 'idle', role: 'none', kernelId: 'mock' };
        }
        return { ...settings };
      }
    },
    defaults: async () => ({
      minecraftRoot: settings.minecraftRoot,
      accountsLocked: false,
      microsoftClientId: '',
      curseForgeConfigured: false,
      secureStorageAvailable: true
    }),
    configure: async () => ({
      minecraftRoot: settings.minecraftRoot,
      accountsLocked: false,
      microsoftClientId: '',
      curseForgeConfigured: false,
      secureStorageAvailable: true
    }),
    accounts: {
      catalog: async () => sampleCatalog(),
      addOffline: async (req) => {
        settings.playerName = req.name;
        return sampleCatalog();
      },
      activate: async () => sampleCatalog(),
      beginMicrosoft: async () => {
        throw new Error('请先配置微软 Client ID');
      },
      completeMicrosoft: async () => sampleCatalog(),
      cancelLogin: async () => ({ cancelled: true }),
      discoverServer: async (req) => ({ serverUrl: req.serverUrl }),
      loginServer: async () => {
        throw new Error('预览模式下不支持外置登录');
      },
      chooseProfile: async () => sampleCatalog(),
      refresh: async () => sampleCatalog(),
      forget: async () => ({ accounts: [], microsoft: { state: 'needs_configuration' } })
    },
    games: {
      catalog: async () => ({
        latest: { release: '1.21.4', snapshot: '25w08a' },
        versions: [
          { id: '1.21.4', type: 'release', releaseTime: '2024-12-03T10:00:00Z' },
          { id: '1.20.1', type: 'release', releaseTime: '2023-06-12T10:00:00Z' }
        ]
      }),
      loaders: async ({ loader }) => ({
        minecraftVersion: '1.20.1',
        loader,
        versions: loader === 'fabric'
          ? [{ version: '0.16.10', stable: true }]
          : loader === 'forge'
            ? [{ version: '47.3.12', stable: true }]
            : []
      }),
      install: async () => {
        throw new Error('预览模式下不执行真实游戏下载');
      },
      snapshot: async () => undefined,
      cancel: async () => {
        throw new Error('无进行中的安装任务');
      },
      resume: async () => {
        throw new Error('无暂停的安装任务');
      },
      adopt: async () => ({
        minecraftRoot: settings.minecraftRoot,
        versionId: '1.21.4',
        gameDir: settings.minecraftRoot,
        javaPath: settings.javaPath
      }),
      setGameDirectory: async (req) => ({ gameDir: req.gameDir })
    },
    content: {
      location: async (req) => ({ gameDir: `${req.minecraftRoot}\\versions\\${req.versionId}`, minecraftVersion: '1.20.1', loader: 'fabric' }),
      search: async (req) => {
        const provider = req.provider === 'all' ? 'modrinth' : req.provider;
        return {
          projects: [
            {
              provider,
              id: 'sodium',
              slug: 'sodium',
              title: 'Sodium',
              description: '现代 Minecraft 渲染性能大幅优化模组',
              kind: req.kind,
              downloads: 42_000_000,
              website: 'https://modrinth.com/mod/sodium'
            },
            {
              provider,
              id: 'iris',
              slug: 'iris',
              title: 'Iris Shaders',
              description: '高性能开源光影加载器，兼容 Sodium',
              kind: req.kind,
              downloads: 18_500_000,
              website: 'https://modrinth.com/mod/iris'
            }
          ],
          offset: 0,
          total: 2,
          limit: 20
        };
      },
      versions: async () => [],
      plan: async () => ({ request: {} as never, versions: [], files: [], warnings: [], blocked: [], manualDownloads: [] }),
      install: async () => idleTask('ready'),
      snapshot: async () => idleTask('idle'),
      cancel: async () => idleTask('canceled'),
      retry: async () => idleTask('idle'),
      installed: async () => [],
      updates: async () => [],
      remove: async () => [],
      inspectPack: async () => ({
        format: 'modrinth',
        name: 'Sample Pack',
        version: '1.0.0',
        minecraftVersion: '1.20.1',
        loader: 'fabric',
        loaderVersion: '0.16.10',
        files: 42,
        optionalFiles: [],
        warnings: []
      }),
      importPack: async () => idleTask('ready'),
      installPack: async () => idleTask('ready'),
      packSnapshot: async () => idleTask('idle'),
      cancelPack: async () => idleTask('canceled'),
      retryPack: async () => idleTask('idle')
    },
    launcher: {
      scanVersions: async () => instances,
      start: async () => ({ started: true }),
      stop: async () => ({ stopped: true, status: 'stopped' }),
      status: async () => ({ status: 'stopped' }),
      onState: () => () => undefined,
      scanJava: async () => [
        {
          path: settings.javaPath,
          source: 'common',
          executable: 'javaw.exe',
          exists: true,
          version: { raw: '21.0.5', major: 21, version: '21.0.5', checkedPath: settings.javaPath }
        }
      ],
      checkJavaVersion: async () => ({ version: '21.0.5', major: 21, raw: '21.0.5' }),
      healthCheck: async () => ({ ok: true, checkedAt: new Date().toISOString(), items: [] }),
      openInstanceGameDirectory: async () => '',
      openInstanceContentDir: async () => '',
      tailLatestLog: async () => ['[12:00:00] [main/INFO]: Environment initialized.'],
      listCrashReports: async () => [],
      analyzeCrash: async () => ({
        summary: '未发现明显崩溃异常。',
        possibleCauses: ['最近一次日志状态正常'],
        suggestions: ['如游戏仍闪退，可点击一键修复校验依赖完整性'],
        evidenceLines: [],
        truncated: false
      })
    },
    instances: {
      readMetadata: async () => ({ instances: {} }),
      updateMetadata: async () => ({ instances: {} }),
      copy: async ({ newVersionId }) => {
        const base = instances[0]!;
        instances = [...instances, { ...base, versionId: newVersionId, versionName: newVersionId }];
        return { versionId: newVersionId };
      },
      trash: async ({ versionId }) => {
        instances = instances.filter((i) => i.versionId !== versionId);
        return { moved: true };
      },
      backup: async () => ({ backupPath: 'C:\\Games\\CraftDeck\\backups\\sample.zip' }),
      restore: async () => ({ restored: true }),
      exportMrpack: async ({ outputPath }) => ({ outputPath }),
      listMods: async () => ({
        mods: [
          { fileName: 'sodium-fabric-0.5.11.jar', filePath: 'sodium.jar', enabled: true, modId: 'sodium', name: 'Sodium', version: '0.5.11', sizeBytes: 1_240_000 },
          { fileName: 'iris-1.7.5.jar.disabled', filePath: 'iris.jar.disabled', enabled: false, modId: 'iris', name: 'Iris Shaders', version: '1.7.5', sizeBytes: 2_310_000 }
        ],
        duplicates: []
      }),
      toggleMod: async () => ({}),
      trashMod: async () => ({}),
      listResourcePacks: async () => [],
      toggleResourcePack: async () => ({}),
      listShaderPacks: async () => [],
      toggleShaderPack: async () => ({}),
      listSaves: async () => [{ saveName: 'New World', savePath: 'C:\\saves\\New World', sizeBytes: 14_500_000 }],
      backupSave: async () => ({ backupPath: 'C:\\backups\\world.zip' }),
      shortcutSupport: async () => ({ supported: true }),
      createShortcut: async () => ({ ok: true, shortcutPath: 'C:\\Users\\Demo\\Desktop\\CraftDeck.lnk' })
    },
    profiles: {
      list: async () => ({ profiles: [] }),
      create: async () => ({}),
      update: async () => ({}),
      apply: async () => ({})
    },
    repair: {
      readSources: async () => ({ selectedSource: 'official', customMirrorBaseUrl: '' }),
      saveSources: async (s) => s,
      plan: async (req) => ({
        versionId: req.versionId,
        minecraftRoot: req.minecraftRoot,
        generatedAt: new Date().toISOString(),
        missingVersionJar: [],
        missingLibraries: [],
        missingAssetsIndex: [],
        missingAssetsObjects: [],
        missingNatives: [],
        unsupportedItems: [],
        warnings: [],
        summary: { autoRepairCount: 0, manualCount: 0, totalDownloadBytes: 0 }
      }),
      start: async () => ({
        ok: false,
        error: { code: 'invalid_state', message: '无需修复' },
        snapshot: { run: null, status: 'idle', tasks: [], totalBytes: 0, downloadedBytes: 0, logs: [] }
      }),
      snapshot: async () => ({ run: null, status: 'idle', tasks: [], totalBytes: 0, downloadedBytes: 0, logs: [] }),
      cancelNow: async () => ({
        ok: false,
        error: { code: 'invalid_state', message: '无运行任务' },
        snapshot: { run: null, status: 'idle', tasks: [], totalBytes: 0, downloadedBytes: 0, logs: [] }
      }),
      onProgress: () => () => undefined
    },
    multiplayer: {
      getStatus: async () => ({ snapshot: mpSnapshot, serverAddress: mpSnapshot.remoteAddress ?? null }),
      hostStart: async ({ lanPort } = {}) => {
        if (!settings.enableMultiplayer) throw new Error('请先在设置中开启一键联机');
        mpSnapshot = lanPort
          ? { phase: 'hosting', role: 'host', inviteCode: 'U/YNZE-U61D-2206-HXRG', lanPort, kernelId: 'mock' }
          : { phase: 'host_waiting_lan', role: 'host', kernelId: 'mock' };
        return { snapshot: mpSnapshot, inviteCode: mpSnapshot.inviteCode ?? null };
      },
      hostContinue: async ({ lanPort }) => {
        mpSnapshot = { phase: 'hosting', role: 'host', inviteCode: 'U/YNZE-U61D-2206-HXRG', lanPort, kernelId: 'mock' };
        return { snapshot: mpSnapshot, inviteCode: mpSnapshot.inviteCode! };
      },
      hostStop: async () => {
        mpSnapshot = { phase: 'idle', role: 'none', kernelId: 'mock' };
        return { snapshot: mpSnapshot };
      },
      joinStart: async () => {
        if (!settings.enableMultiplayer) throw new Error('请先在设置中开启一键联机');
        mpSnapshot = { phase: 'joined', role: 'guest', remoteAddress: { host: '127.0.0.1', port: 25565 }, kernelId: 'mock' };
        return { snapshot: mpSnapshot, serverAddress: { host: '127.0.0.1', port: 25565 } };
      },
      joinStop: async () => {
        mpSnapshot = { phase: 'idle', role: 'none', kernelId: 'mock' };
        return { snapshot: mpSnapshot };
      },
      inviteCopy: async () => ({ inviteCode: mpSnapshot.inviteCode ?? 'U/YNZE-U61D-2206-HXRG' })
    }
  };
}
