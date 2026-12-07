import type { InstanceMetadata } from '../../../../../src/launcher/instanceMetadata.js';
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
  // Browser preview switches: ?theme=dark, ?mp=1 (multiplayer on).
  const params = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : new URLSearchParams();
  const previewTheme = params.get('theme');
  let settings: LauncherSettings = {
    downloadSourceMode: 'auto',
    allowTemurinGithubProxies: false,
    enableMultiplayer: params.get('mp') === '1',
    theme: previewTheme === 'dark' || previewTheme === 'system' ? previewTheme : 'light',
    minecraftRoot: 'C:\\Games\\CraftDeck\\.minecraft',
    javaPath: 'C:\\Program Files\\Eclipse Adoptium\\jdk-21.0.5.11-hotspot\\bin\\javaw.exe',
    playerName: 'Alex',
    maxMemoryMb: 4096,
    minMemoryMb: 512,
    extraJvmArgs: '',
    gameWindowWidth: 1280,
    gameWindowHeight: 720,
    selectedVersionId: 'Fabric 1.20.1',
    authMode: 'offline',
    versionIsolationMode: 'all'
  };

  const ROOT = 'C:\\Games\\CraftDeck\\.minecraft';
  const makeInstance = (
    versionId: string,
    minecraftVersion: string,
    loaderType: LauncherVersionInfo['loaderType'],
    extra: Partial<LauncherVersionInfo> = {}
  ): LauncherVersionInfo => {
    const versionPath = `${ROOT}\\versions\\${versionId}`;
    return {
      versionId,
      versionName: versionId,
      versionPath,
      jsonPath: `${versionPath}\\${versionId}.json`,
      minecraftVersion,
      loaderType,
      mainClass: loaderType === 'vanilla' ? 'net.minecraft.client.main.Main' : 'cpw.mods.bootstraplauncher.BootstrapLauncher',
      isModpack: false,
      isLaunchable: true,
      missing: [],
      hasMods: loaderType !== 'vanilla',
      hasConfig: loaderType !== 'vanilla',
      hasKubejs: false,
      hasResourcepacks: true,
      hasSaves: true,
      hasLogs: true,
      paths: makeVersionPaths(versionPath),
      ...extra
    };
  };

  // Sample data for the browser preview only. Real data comes from the user's .minecraft.
  let instances: LauncherVersionInfo[] = [
    makeInstance('Fabric 1.20.1', '1.20.1', 'fabric', { mainClass: 'net.fabricmc.loader.impl.launch.knot.KnotClient' }),
    makeInstance('1.21.4', '1.21.4', 'vanilla', { versionName: '1.21.4 原版' }),
    makeInstance('暮色森林整合包', '1.20.1', 'forge', { isModpack: true, hasKubejs: true }),
    makeInstance('NeoForge 1.21.1', '1.21.1', 'neoforge'),
    makeInstance('Forge 1.12.2', '1.12.2', 'forge', {
      missing: ['libraries/net/minecraftforge/forge/1.12.2-14.23.5.2860/forge-1.12.2-14.23.5.2860.jar', 'assets/indexes/1.12.json']
    })
  ];

  const daysAgo = (days: number, hour = 21) => {
    const d = new Date();
    d.setDate(d.getDate() - days);
    d.setHours(hour, 14, 0, 0);
    return d.toISOString();
  };
  const meta = (versionId: string, lastPlayedAt: string, extra: Partial<InstanceMetadata> = {}): InstanceMetadata => ({
    versionId,
    displayName: '',
    notes: '',
    iconPath: '',
    tags: [],
    lastPlayedAt,
    totalPlaytimeSeconds: 0,
    favorite: false,
    autoBackupSaveOnLaunch: false,
    customJavaPath: '',
    customJvmArgs: '',
    linkedModpackKnowledgeId: '',
    createdAt: daysAgo(60),
    updatedAt: lastPlayedAt,
    ...extra
  });
  let metadata: Record<string, InstanceMetadata> = {
    'Fabric 1.20.1': meta('Fabric 1.20.1', daysAgo(0, 20), { totalPlaytimeSeconds: 45_000, notes: '日常生存与光影测试' }),
    '1.21.4': meta('1.21.4', daysAgo(3), { totalPlaytimeSeconds: 12_600 }),
    '暮色森林整合包': meta('暮色森林整合包', daysAgo(1), { customMaxMemoryMb: 6144, favorite: true, totalPlaytimeSeconds: 118_800, notes: '和朋友联机开荒用' }),
    'NeoForge 1.21.1': meta('NeoForge 1.21.1', daysAgo(12), { totalPlaytimeSeconds: 5_400 }),
    'Forge 1.12.2': meta('Forge 1.12.2', '')
  };

  const JAVA_21 = 'C:\\Program Files\\Eclipse Adoptium\\jdk-21.0.5.11-hotspot\\bin\\javaw.exe';
  const JAVA_17 = 'C:\\Program Files\\Eclipse Adoptium\\jdk-17.0.13.11-hotspot\\bin\\javaw.exe';
  const JAVA_8 = 'C:\\Program Files\\Java\\jre1.8.0_421\\bin\\javaw.exe';

  const ACCOUNT_OFFLINE = '00000000-0000-4000-8000-000000000001';
  const ACCOUNT_MS = '00000000-0000-4000-8000-000000000003';
  let activeAccountId = ACCOUNT_OFFLINE;
  let accountList = [
    {
      id: ACCOUNT_OFFLINE,
      provider: 'offline' as const,
      profile: { id: '00000000-0000-4000-8000-000000000002', name: 'Alex' },
      status: 'ready' as const,
      updatedAt: daysAgo(0)
    },
    {
      id: ACCOUNT_MS,
      provider: 'microsoft' as const,
      profile: { id: '00000000-0000-4000-8000-000000000004', name: 'Steve_CN' },
      status: 'ready' as const,
      updatedAt: daysAgo(5)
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

  let microsoftClientId = '';
  let curseForgeConfigured = false;
  const sampleCatalog = () => ({
    accounts: accountList.map((a) => ({ ...a, profile: { ...a.profile } })),
    activeAccountId,
    microsoft: { state: (microsoftClientId ? 'configured' : 'needs_configuration') as 'configured' | 'needs_configuration' }
  });

  return {
    isMock: true,
    windowControls: {
      isMaximized: async () => false,
      minimize: async () => undefined,
      toggleMaximize: async () => false,
      close: async () => undefined,
      onMaximizedChange: () => () => undefined
    },
    dialogs: {
      selectDirectory: async () => settings.minecraftRoot,
      selectFile: async () => null,
      selectSaveMrpack: async (name) => `C:\\Users\\Demo\\Desktop\\${name || 'modpack'}.mrpack`,
      selectSaveZip: async (name) => `C:\\Users\\Demo\\Desktop\\${name || 'craftdeck-config'}.zip`,
      selectSaveBat: async (name) => `C:\\Users\\Demo\\Desktop\\${name || 'launch'}.bat`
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
      microsoftClientId,
      curseForgeConfigured,
      secureStorageAvailable: true
    }),
    configure: async (patch) => {
      if (patch.microsoftClientId !== undefined) {
        if (patch.microsoftClientId && !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(patch.microsoftClientId)) {
          throw new Error('microsoft_client_id_invalid');
        }
        microsoftClientId = patch.microsoftClientId;
      }
      if (patch.curseForgeApiKey !== undefined) {
        curseForgeConfigured = patch.curseForgeApiKey !== null && patch.curseForgeApiKey.trim().length > 0;
      }
      return {
        minecraftRoot: settings.minecraftRoot,
        accountsLocked: false,
        microsoftClientId,
        curseForgeConfigured,
        secureStorageAvailable: true
      };
    },
    accounts: {
      catalog: async () => sampleCatalog(),
      addOffline: async (req) => {
        const id = `00000000-0000-4000-8000-${String(Date.now()).slice(-12).padStart(12, '0')}`;
        accountList = [
          ...accountList,
          { id, provider: 'offline' as const, profile: { id: `${id}-p`, name: req.name }, status: 'ready' as const, updatedAt: new Date().toISOString() }
        ];
        activeAccountId = id;
        settings.playerName = req.name;
        return sampleCatalog();
      },
      activate: async ({ accountId }) => {
        activeAccountId = accountId;
        return sampleCatalog();
      },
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
      forget: async ({ accountId }) => {
        accountList = accountList.filter((a) => a.id !== accountId);
        if (activeAccountId === accountId) activeAccountId = accountList[0]?.id ?? '';
        return sampleCatalog();
      }
    },
    games: {
      catalog: async () => ({
        latest: { release: '1.21.4', snapshot: '25w08a' },
        versions: [
          { id: '25w08a', type: 'snapshot', releaseTime: '2025-02-19T13:00:00Z' },
          { id: '25w07a', type: 'snapshot', releaseTime: '2025-02-12T13:00:00Z' },
          { id: '1.21.4', type: 'release', releaseTime: '2024-12-03T10:00:00Z' },
          { id: '1.21.3', type: 'release', releaseTime: '2024-10-23T10:00:00Z' },
          { id: '1.21.1', type: 'release', releaseTime: '2024-08-08T10:00:00Z' },
          { id: '1.20.6', type: 'release', releaseTime: '2024-04-29T10:00:00Z' },
          { id: '1.20.4', type: 'release', releaseTime: '2023-12-07T10:00:00Z' },
          { id: '1.20.1', type: 'release', releaseTime: '2023-06-12T10:00:00Z' },
          { id: '1.19.2', type: 'release', releaseTime: '2022-08-05T10:00:00Z' },
          { id: '1.18.2', type: 'release', releaseTime: '2022-02-28T10:00:00Z' },
          { id: '1.16.5', type: 'release', releaseTime: '2021-01-15T10:00:00Z' },
          { id: '1.12.2', type: 'release', releaseTime: '2017-09-18T10:00:00Z' }
        ]
      }),
      loaders: async ({ minecraftVersion, loader }) => ({
        minecraftVersion,
        loader,
        versions: loader === 'fabric'
          ? [{ version: '0.16.10', stable: true }, { version: '0.16.9', stable: true }]
          : loader === 'quilt'
            ? [{ version: '0.28.0', stable: true }]
            : loader === 'forge'
              ? [{ version: '47.3.12', stable: true }, { version: '47.3.0', stable: true }]
              : loader === 'neoforge'
                ? [{ version: '21.1.115', stable: true }]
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
      location: async (req) => {
        const inst = instances.find((i) => i.versionId === req.versionId);
        const mode = settings.versionIsolationMode ?? 'all';
        const isolated = mode === 'all' || (mode === 'modded' && inst?.loaderType !== 'vanilla');
        return {
          gameDir: isolated ? `${req.minecraftRoot}\\versions\\${req.versionId}` : req.minecraftRoot,
          minecraftVersion: inst?.minecraftVersion ?? '1.20.1',
          loader: inst?.loaderType ?? 'fabric',
          isolationMode: isolated ? 'isolated' : 'shared'
        };
      },
      search: async (req) => {
        const provider = req.provider === 'all' ? 'modrinth' : req.provider;
        const rows = [
          ['sodium', 'Sodium', '钠', '重写渲染引擎，帧数通常能翻倍', 98_400_000],
          ['iris', 'Iris Shaders', '鸢尾花', '与 Sodium 兼容的光影加载器', 61_200_000],
          ['fabric-api', 'Fabric API', undefined, 'Fabric 模组的基础依赖库', 112_700_000],
          ['lithium', 'Lithium', '锂', '优化游戏逻辑和服务端性能，不改变玩法', 45_900_000],
          ['modmenu', 'Mod Menu', '模组菜单', '在游戏里查看和配置已安装的模组', 52_300_000],
          ['jei', 'Just Enough Items', 'JEI 物品管理器', '查看物品合成配方和用途', 286_000_000],
          ['xaeros-minimap', "Xaero's Minimap", 'Xaero 小地图', '屏幕角落的小地图和路径点', 74_800_000]
        ] as const;
        const q = (req.query ?? '').trim().toLowerCase();
        const projects = rows
          .filter(([, title, zh]) => !q || title.toLowerCase().includes(q) || (zh ?? '').includes(q))
          .map(([id, title, chineseTitle, description, downloads]) => ({
            provider,
            id,
            slug: id,
            title,
            ...(chineseTitle ? { chineseTitle } : {}),
            description,
            kind: req.kind,
            downloads,
            website: `https://modrinth.com/mod/${id}`
          }));
        return { projects, offset: 0, total: projects.length, limit: 20 };
      },
      project: async (req) => ({
        provider: req.provider,
        id: req.projectId,
        slug: req.projectId,
        title: req.projectId === 'sodium' ? 'Sodium' : req.projectId,
        chineseTitle: req.projectId === 'sodium' ? '钠' : undefined,
        description: 'A modern rendering engine for Minecraft that greatly improves frame rates.',
        chineseDescription: '重写渲染引擎，帧数通常能翻倍，并减少卡顿。',
        body: '# 项目简介\n\n这是一个预览模式下的资源详情示例。\n\n## 主要特性\n- 显著提升渲染帧率与区块加载流畅度\n- 兼容主流光影与常见模组生态\n- 开箱即用，支持在视频设置中细致调整',
        kind: req.kind ?? 'mod',
        downloads: 98_400_000,
        followers: 120_000,
        published: '2021-01-01T00:00:00Z',
        updated: '2025-02-15T10:00:00Z',
        website: `https://modrinth.com/${req.kind ?? 'mod'}/${req.projectId}`,
        author: 'jellysquid3',
        authors: ['jellysquid3'],
        categories: ['optimization', 'performance'],
        gameVersions: ['1.21.4', '1.21.1', '1.20.1'],
        loaders: ['fabric', 'neoforge'],
        clientSide: 'required',
        serverSide: 'unsupported',
        license: 'LGPL-3.0',
        links: {
          website: `https://modrinth.com/${req.kind ?? 'mod'}/${req.projectId}`,
          source: 'https://github.com/CaffeineMC/sodium'
        },
        gallery: []
      }),
      translate: async (req) => ({
        summary: req.summary,
        body: req.body,
        captions: req.captions,
        translated: true
      }),
      versions: async (req) => [
        {
          provider: 'modrinth' as const,
          id: `${req.projectId}-latest`,
          projectId: req.projectId,
          name: `${req.projectId} for ${req.minecraftVersion ?? '1.20.1'}`,
          version: '1.0.0',
          published: '2025-01-20T08:00:00Z',
          releaseChannel: 'release' as const,
          minecraftVersions: [req.minecraftVersion ?? '1.20.1'],
          loaders: ['fabric', 'forge', 'neoforge', 'quilt'],
          files: [],
          dependencies: []
        }
      ],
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
        { path: JAVA_21, source: 'common', executable: 'javaw.exe', exists: true, version: { raw: '21.0.5', major: 21, version: '21.0.5', checkedPath: JAVA_21 } },
        { path: JAVA_17, source: 'common', executable: 'javaw.exe', exists: true, version: { raw: '17.0.13', major: 17, version: '17.0.13', checkedPath: JAVA_17 } },
        { path: JAVA_8, source: 'common', executable: 'javaw.exe', exists: true, version: { raw: '1.8.0_421', major: 8, version: '1.8.0_421', checkedPath: JAVA_8 } }
      ],
      installJava: async ({ major }) => ({ major, javaPath: JAVA_21, releaseName: `jdk-${major}` }),
      checkJavaVersion: async () => ({ version: '21.0.5', major: 21, raw: '21.0.5' }),
      healthCheck: async (req) => {
        const inst = instances.find((i) => i.versionId === (req?.versionId ?? settings.selectedVersionId));
        const broken = Boolean(inst && inst.missing.length > 0);
        const legacyMismatch = Boolean(inst?.minecraftVersion === '1.12.2' && settings.javaPath.includes('jdk-21'));
        const items = [
          { id: 'java_exists' as const, label: 'Java 可执行文件', ok: true, severity: 'ok' as const, detail: 'Java 21.0.5' },
          legacyMismatch
            ? { id: 'java_version' as const, label: 'Java 版本建议', ok: true, severity: 'warning' as const, detail: '建议 Java 8，当前 Java 21 版本过高，可能导致 1.12.2 崩溃。' }
            : { id: 'java_version' as const, label: 'Java 版本', ok: true, severity: 'ok' as const, detail: '满足当前实例要求' },
          broken
            ? { id: 'libraries' as const, label: '依赖库', ok: false, severity: 'error' as const, detail: `缺少 ${inst!.missing.length} 个文件` }
            : { id: 'libraries' as const, label: '依赖库', ok: true, severity: 'ok' as const, detail: '完整' },
          { id: 'jvm_args' as const, label: '内存参数', ok: true, severity: 'ok' as const, detail: '系统可用内存 16 GB' }
        ];
        return { ok: !broken, checkedAt: new Date().toISOString(), items };
      },
      openInstanceGameDirectory: async () => '',
      openInstanceContentDir: async () => '',
      tailLatestLog: async () => ['[12:00:00] [main/INFO]: Environment initialized.'],
      getLiveLogs: async () => [
        '[12:00:00] [main/INFO]: Loading Minecraft 1.20.1 with Fabric Loader 0.16.10',
        '[12:00:02] [Render thread/INFO]: Loaded Sodium 0.5.11 & Iris 1.7.5'
      ],
      onLogLine: () => () => undefined,
      searchLogs: async ({ query }) =>
        query.trim()
          ? [{ source: 'latest.log', lineNumber: 42, line: `[12:00:05] [main/INFO]: Matched "${query.trim()}" in preview log.` }]
          : [],
      listCrashReports: async () => [],
      analyzeCrash: async () => ({
        summary: '未发现明显崩溃异常。',
        possibleCauses: ['最近一次日志状态正常'],
        suggestions: ['如游戏仍闪退，可点击一键修复校验依赖完整性'],
        evidenceLines: [],
        truncated: false
      }),
      exportDiagnostics: async ({ versionId }) => ({
        packagePath: `C:\\Games\\CraftDeck\\diagnostics\\diag-${versionId}.zip`,
        fileName: `diag-${versionId}.zip`,
        includedFiles: ['summary.json', 'latest.log', 'mods.json']
      }),
      discoverRoots: async () => [
        { path: 'C:\\Users\\Demo\\AppData\\Roaming\\.minecraft', sourceLabel: '官方启动器 / 通用目录', versionCount: 3, saveCount: 2, isCurrent: false }
      ],
      recommendMemory: async ({ isModpack, modCount = 0 } = {}) => ({
        profile: !isModpack ? 'vanilla' : modCount >= 150 ? 'large_modpack' : 'small_modpack',
        systemMemoryMb: 16384,
        maxAllowedMb: 12288,
        recommendedMinMb: isModpack ? 1024 : 512,
        recommendedMaxMb: !isModpack ? 4096 : modCount >= 150 ? 8192 : 6144,
        notes: ['原版建议 2G-4G，整合包建议 4G-8G。']
      }),
      speedTest: async () => [
        { id: 'bmclapi', label: 'BMCLAPI 镜像', role: 'game', ok: true, latencyMs: 42, statusCode: 200 },
        { id: 'mojang', label: 'Mojang 官方', role: 'game', ok: true, latencyMs: 218, statusCode: 200 },
        { id: 'mcim', label: 'MCIM 模组镜像', role: 'content', ok: true, latencyMs: 56, statusCode: 200 },
        { id: 'modrinth', label: 'Modrinth 官方', role: 'content', ok: true, latencyMs: 264, statusCode: 200 }
      ],
      exportConfigBundle: async ({ outputPath }) => ({ outputPath, includedFiles: ['launcher-settings.json', 'favorite-servers.json'] }),
      importConfigBundle: async () => ({ restoredFiles: ['launcher-settings.json', 'favorite-servers.json'], exportedAt: new Date().toISOString() }),
      classifyDropFiles: async ({ filePaths }) => filePaths.map((filePath) => ({
        filePath,
        fileName: filePath.split(/[\\/]/).pop() || filePath,
        sizeBytes: 1024 * 512,
        kind: filePath.endsWith('.mrpack') ? 'modpack' : filePath.endsWith('.jar') ? 'mod' : 'resourcepack',
        detail: '示例文件'
      })),
      processStats: async () => null,
      openGraphicsSettings: async () => ({ opened: true, copiedJavaPath: true })
    },
    instances: {
      readMetadata: async () => ({ instances: { ...metadata } }),
      updateMetadata: async ({ versionId, patch }) => {
        const current = metadata[versionId] ?? meta(versionId, '');
        metadata = { ...metadata, [versionId]: { ...current, ...(patch as Partial<InstanceMetadata>), updatedAt: new Date().toISOString() } };
        return { instances: { ...metadata } };
      },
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
      exportMrpack: async ({ outputPath }) => ({ outputPath, downloadFiles: 3, overrideFiles: 12 }),
      importLocalFiles: async ({ filePaths }) => ({
        imported: filePaths.map((p) => p.split(/[\\/]/).pop() || p),
        skipped: []
      }),
      syncAssets: async ({ categories }) => ({ copiedFiles: categories.length * 2, skippedFiles: 0, categories }),
      optionsTemplateStatus: async () => ({ exists: false }),
      saveOptionsTemplate: async () => ({ saved: true, templatePath: 'C:\\CraftDeck\\default-options.txt', sizeBytes: 1024 }),
      applyOptionsTemplate: async () => ({ applied: true }),
      listMods: async () => ({
        mods: [
          { fileName: 'fabric-api-0.92.3+1.20.1.jar', filePath: 'fabric-api.jar', enabled: true, modId: 'fabric-api', name: 'Fabric API', chineseTitle: 'Fabric API', version: '0.92.3', sizeBytes: 2_180_000 },
          { fileName: 'sodium-fabric-0.5.11.jar', filePath: 'sodium.jar', enabled: true, modId: 'sodium', name: 'Sodium', chineseTitle: '钠', chineseDescription: '重写渲染引擎，帧数通常能翻倍', version: '0.5.11', sizeBytes: 1_240_000 },
          { fileName: 'lithium-fabric-0.11.2.jar', filePath: 'lithium.jar', enabled: true, modId: 'lithium', name: 'Lithium', chineseTitle: '锂', version: '0.11.2', sizeBytes: 740_000 },
          { fileName: 'modmenu-7.2.2.jar', filePath: 'modmenu.jar', enabled: true, modId: 'modmenu', name: 'Mod Menu', chineseTitle: '模组菜单', version: '7.2.2', sizeBytes: 610_000 },
          { fileName: 'iris-1.7.5.jar.disabled', filePath: 'iris.jar.disabled', enabled: false, modId: 'iris', name: 'Iris Shaders', chineseTitle: '[Iris] 鸢尾花光影', version: '1.7.5', sizeBytes: 2_310_000 }
        ],
        duplicates: []
      }),
      toggleMod: async () => ({}),
      trashMod: async () => ({}),
      listModPresets: async () => [],
      saveModPreset: async ({ name, enabledFiles }) => [{ id: 'p1', name, enabledFiles, updatedAt: new Date().toISOString() }],
      deleteModPreset: async () => [],
      listResourcePacks: async () => [],
      toggleResourcePack: async () => ({}),
      reorderResourcePack: async () => ({}),
      listShaderPacks: async () => [],
      toggleShaderPack: async () => ({}),
      listConfigs: async () => [
        { relativePath: 'config/sodium-options.json', filePath: 'C:\\config\\sodium-options.json', extension: '.json', sizeBytes: 1840, modifiedAt: daysAgo(1), hasSensitiveFields: false },
        { relativePath: 'config/iris.properties', filePath: 'C:\\config\\iris.properties', extension: '.properties', sizeBytes: 512, modifiedAt: daysAgo(2), hasSensitiveFields: false }
      ],
      previewConfig: async ({ relativePath }) => ({
        relativePath,
        filePath: `C:\\${relativePath}`,
        extension: '.json',
        sizeBytes: 1840,
        modifiedAt: daysAgo(1),
        hasSensitiveFields: false,
        content: '{\n  "quality": {\n    "weather_quality": "DEFAULT",\n    "leaves_quality": "FANCY"\n  },\n  "performance": {\n    "chunk_builder_threads": 0\n  }\n}\n',
        truncated: false
      }),
      backupConfig: async ({ relativePath }) => ({ relativePath, backupPath: `C:\\backups\\${relativePath.replace(/\//g, '_')}` }),
      readConfigForEdit: async ({ relativePath }) => ({
        relativePath,
        filePath: `C:\\${relativePath}`,
        extension: '.json',
        sizeBytes: 1840,
        modifiedAt: daysAgo(1),
        hasSensitiveFields: false,
        content: '{\n  "quality": {\n    "weather_quality": "DEFAULT"\n  }\n}\n'
      }),
      saveConfig: async ({ relativePath, content }) => ({
        relativePath,
        backupPath: `C:\\backups\\${relativePath.replace(/\//g, '_')}`,
        sizeBytes: content.length,
        modifiedAt: new Date().toISOString()
      }),
      readGameOptions: async () => ({
        exists: true,
        lang: 'zh_cn',
        renderDistance: 12,
        maxFps: 120,
        fovDegrees: 70,
        fullscreen: false,
        skipTutorial: true,
        rawKeysCount: 42
      }),
      saveGameOptions: async ({ patch }) => ({
        exists: true,
        lang: patch.lang ?? 'zh_cn',
        renderDistance: patch.renderDistance ?? 12,
        maxFps: patch.maxFps ?? 120,
        fovDegrees: patch.fovDegrees ?? 70,
        fullscreen: patch.fullscreen ?? false,
        skipTutorial: patch.skipTutorial ?? true,
        rawKeysCount: 42
      }),
      ensureChineseLanguage: async () => ({ applied: true, lang: 'zh_cn' }),
      readAllCovers: async () => ({}),
      setCover: async ({ versionId }) => ({ coverPath: `C:\\covers\\${versionId}.png`, dataUrl: '' }),
      setCoverFromScreenshot: async ({ versionId }) => ({ coverPath: `C:\\covers\\${versionId}.png`, dataUrl: '' }),
      clearCover: async () => ({ cleared: true }),
      listSaves: async () => [
        { saveName: '生存一周目', folderName: '生存一周目', savePath: 'C:\\saves\\生存一周目', levelName: '生存一周目', gameType: 0, hardcore: false, seed: '-418923741029384', versionName: '1.20.1', lastPlayed: daysAgo(0, 20), sizeBytes: 182_400_000 },
        { saveName: '红石实验', folderName: '红石实验', savePath: 'C:\\saves\\红石实验', levelName: '红石实验', gameType: 1, hardcore: false, seed: '1029384756', versionName: '1.20.1', lastPlayed: daysAgo(6), sizeBytes: 24_100_000 },
        { saveName: 'New World', folderName: 'New World', savePath: 'C:\\saves\\New World', levelName: 'New World', gameType: 0, hardcore: true, seed: '9988776655', versionName: '1.20.1', lastPlayed: daysAgo(30), sizeBytes: 14_500_000 }
      ],
      copySave: async ({ newSaveName }) => ({ saveName: newSaveName, savePath: `C:\\saves\\${newSaveName}` }),
      trashSave: async ({ saveName }) => ({ saveName, trashPath: `C:\\trash\\${saveName}` }),
      backupSave: async () => ({ backupPath: 'C:\\backups\\world.zip' }),
      restoreSave: async ({ restoreSaveName }) => ({ saveName: restoreSaveName || 'Restored World', savePath: 'C:\\saves\\Restored World' }),
      importWorldZip: async ({ worldName }) => ({ saveName: worldName || 'ImportedWorld', savePath: 'C:\\saves\\ImportedWorld' }),
      exportWorldZip: async ({ outputPath }) => ({ outputPath, fileCount: 12, sizeBytes: 4_200_000 }),
      updateSaveLevelDat: async () => ({ backupPath: 'C:\\saves\\level.dat_craftdeck_bak' }),
      listDatapacks: async () => [],
      toggleDatapack: async () => ({}),
      trashDatapack: async () => ({}),
      importLocalDatapack: async ({ filePath }) => ({ fileName: filePath.split(/[\\/]/).pop() || 'dp.zip', destPath: 'C:\\datapacks\\dp.zip' }),
      exportBat: async ({ outputPath }) => ({ outputPath, missingCount: 0 }),
      listScreenshots: async () => [],
      readScreenshot: async ({ fileName }) => ({ fileName, dataUrl: '', sizeBytes: 0 }),
      copyScreenshot: async () => ({ copied: true }),
      revealScreenshot: async () => ({ revealed: true }),
      trashScreenshot: async ({ fileName }) => ({ fileName, trashPath: '' }),
      shortcutSupport: async () => ({ supported: true }),
      createShortcut: async () => ({ ok: true, shortcutPath: 'C:\\Users\\Demo\\Desktop\\CraftDeck.lnk' }),
      startupSelection: async () => ({ instanceId: null })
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
    },
    servers: {
      list: async () => [
        { id: 'demo-1', name: 'Hypixel', host: 'mc.hypixel.net', port: 25565 },
        { id: 'demo-2', name: '好友生存服', host: '127.0.0.1', port: 25565 }
      ],
      upsert: async () => [],
      remove: async () => [],
      ping: async ({ host, port = 25565 }) => ({
        online: host === 'mc.hypixel.net',
        host,
        port,
        latencyMs: 128,
        playersOnline: 32410,
        playersMax: 200000,
        motd: 'Hypixel Network'
      }),
      importFromInstance: async () => ({ importedCount: 1, foundCount: 2, servers: [{ id: 'demo-1', name: 'Hypixel', host: 'mc.hypixel.net', port: 25565 }] }),
      syncToInstance: async () => ({ addedCount: 2, totalCount: 2, serversDatPath: 'C:\\Games\\CraftDeck\\.minecraft\\servers.dat' })
    },
    skins: {
      get: async ({ accountId }) => ({ accountId, source: 'none' }),
      setOffline: async ({ accountId }) => ({ accountId, source: 'offline-custom' }),
      clearOffline: async () => ({ cleared: true }),
      applyOfflinePack: async () => ({ packFileName: 'CraftDeck-OfflineSkin.zip', packPath: 'C:\\resourcepacks\\CraftDeck-OfflineSkin.zip' })
    },
    updater: {
      check: async () => ({
        currentVersion: '0.1.0',
        latestVersion: '0.1.0',
        hasUpdate: false,
        checkedAt: new Date().toISOString()
      }),
      status: async () => ({ status: 'idle', downloadedBytes: 0, totalBytes: 0, percent: 0 }),
      download: async () => ({ status: 'ready', version: '0.1.0', filePath: 'C:\\Mock\\CraftDeck-Setup.exe', downloadedBytes: 1024, totalBytes: 1024, percent: 100 }),
      cancel: async () => ({ status: 'canceled', downloadedBytes: 0, totalBytes: 0, percent: 0 }),
      install: async () => ({ launched: true, filePath: 'C:\\Mock\\CraftDeck-Setup.exe' }),
      onProgress: () => () => undefined
    },
    storage: {
      analyze: async () => ({
        totalBytes: 420_000_000,
        modsBytes: 128_000_000,
        savesBytes: 221_000_000,
        logsBytes: 14_000_000,
        trashBytes: 18_500_000,
        screenshotsBytes: 8_500_000,
        backupsBytes: 30_000_000,
        perInstance: [
          {
            versionId: 'Fabric 1.20.1',
            gameDir: 'C:\\Games\\CraftDeck\\.minecraft\\versions\\Fabric 1.20.1',
            modsBytes: 48_000_000,
            savesBytes: 182_000_000,
            logsBytes: 6_000_000,
            trashBytes: 12_000_000,
            screenshotsBytes: 5_000_000,
            totalBytes: 253_000_000
          }
        ]
      }),
      clean: async ({ target }) => ({ target, deletedFiles: 4, freedBytes: 12_400_000 })
    },
    voice: {
      setHotkey: async ({ enabled, accelerator }) => ({ registered: enabled, accelerator: accelerator ?? 'CommandOrControl+Shift+M' }),
      updateOverlay: async ({ visible }) => ({ visible }),
      fetchRelayIce: async () => ({ iceServers: [] }),
      onToggleMute: () => () => undefined
    }
  };
}
