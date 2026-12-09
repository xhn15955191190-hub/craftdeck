import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { redactSensitiveText } from '../src/desktop/appConfig.js';
import { isNonSymlinkRealpathEquivalent } from '../src/launcher/pathSecurity.js';
import { assertRegularDirectory, downloadContentFile, fetchContentJson, resolveCustomContentMirrorUrl } from '../src/launcher/content/contentHttp.js';
import { createHash } from 'node:crypto';
import { readBackupArchiveEntries, writeZipArchive } from '../src/desktop/backupService.js';
import { resolveStableLauncherPath } from '../src/desktop/launcherShortcutMigration.js';
import { ContentProviderClient } from '../src/launcher/content/contentProviders.js';
import { ContentCoordinator } from '../src/launcher/content/contentCoordinator.js';
import { pickRecommendedContentVersion } from '../src/launcher/content/contentVersionPicker.js';
import { ContentTranslator, isPredominantlyChinese } from '../src/launcher/content/contentTranslator.js';
import { contentSearchSchema } from '../src/desktop/launcherContentSchemas.js';
import { formatPlaytime, sanitizeInstanceId } from '../apps/desktop/renderer/src/format.js';
import { analyzeCrashLocally } from '../src/launcher/crashAnalyzer.js';
import { instanceMetadataSchema } from '../src/launcher/instanceMetadata.js';
import { launcherSettingsSchema } from '../src/launcher/launcherSchemas.js';
import { listResourcePacks, reorderResourcePack, setResourcePackEnabled } from '../src/launcher/resourcePackManager.js';
import { listShaderPacks, setShaderPackEnabled } from '../src/launcher/shaderPackManager.js';
import {
  checkLauncherUpdate,
  compareSemver,
  downloadLauncherUpdateInstaller,
  isTrustedInstallerDownloadUrl,
  verifyDownloadedUpdateInstaller
} from '../src/launcher/appUpdater.js';
import { readConfigFileForEdit, saveConfigFile } from '../src/launcher/configManager.js';
import { listSaveDatapacks, toggleSaveDatapack, trashSaveDatapack } from '../src/launcher/datapackManager.js';
import { ensureDefaultChineseLanguage, readGameOptions, saveGameOptions } from '../src/launcher/gameOptionsManager.js';
import { clearInstanceCover, readAllInstanceCoverDataUrls, saveInstanceCover } from '../src/launcher/instanceCoverManager.js';
import { applyGlobalOptionsTemplate, saveGlobalOptionsTemplate, syncInstanceAssets } from '../src/launcher/instanceSync.js';
import { discoverMinecraftRoots } from '../src/launcher/launcherDiscovery.js';
import { exportLauncherConfigBundle, importLauncherConfigBundle } from '../src/launcher/launcherConfigBackup.js';
import { buildWorldConnectArgs } from '../src/launcher/launchCommandBuilder.js';
import { renderWindowsLaunchBat } from '../src/launcher/launchScriptExporter.js';
import { checkJvmPresetCompatibility } from '../src/launcher/jvmPresets.js';
import { createBisectSession, recordBisectOutcome } from '../src/launcher/modBisect.js';
import { diffModLists, normalizeModDiffKey, parseModManifestOrList } from '../src/launcher/modDiff.js';
import { deleteModPreset, formatModManifestText, listModPresets, saveModPreset } from '../src/launcher/modPresetManager.js';
import {
  decodeMqttPackets,
  deriveVoiceTopicKey,
  encodeMqttConnect,
  encodeMqttPingReq,
  encodeMqttPublish,
  encodeMqttSubscribe,
  generateShortVoiceRoomCode,
  MQTT_PACKET
} from '../src/launcher/mqttLite.js';
import { decodeModifiedUtf8, encodeModifiedUtf8, getNbtCompound, getNbtNumber, NBT_TAG, parseNbtBuffer, serializeNbtCompound } from '../src/launcher/nbtLite.js';
import { testDownloadSourcesLatency } from '../src/launcher/networkSpeedTest.js';
import { parseWindowsTasklistMemoryMb } from '../src/launcher/processMetrics.js';
import { autoBackupLatestSaveOnLaunch, exportWorldZip, importWorldZip, listSaves, updateSaveLevelDat } from '../src/launcher/saveManager.js';
import { listScreenshots, readScreenshotDataUrl, trashScreenshot } from '../src/launcher/screenshotManager.js';
import { parseServerAddressInput, removeFavoriteServer, upsertFavoriteServer } from '../src/launcher/serverListManager.js';
import { readInstanceServersDat, syncFavoriteServersToInstance } from '../src/launcher/serversDatManager.js';
import { classifyDropFiles } from '../src/launcher/smartDropClassifier.js';
import { analyzeLauncherStorage, cleanStorageTarget } from '../src/launcher/storageManager.js';
import { assertSafeArchiveEntryName, writeStreamingZip } from '../src/launcher/streamingBackupZip.js';
import { isSafeVoiceHotkeyAccelerator } from '../apps/desktop/main/ipc/voiceIpc.js';
import { createDefaultMultiplayerKernel } from '../src/multiplayer/kernel/createDefaultKernel.js';
import { MULTIPLAYER_IPC } from '../src/multiplayer/multiplayerSchemas.js';
import {
  disposeMultiplayerSession,
  registerMultiplayerIpc,
  resetMultiplayerSessionForTests
} from '../apps/desktop/main/ipc/multiplayerIpc.js';

const electronMock = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  return {
    handlers,
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => Promise<unknown>) => {
      handlers.set(channel, handler);
    })
  };
});

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: electronMock.handle }
}));

describe('CraftDeck core architecture & decoupling', () => {
  it('defaults enableMultiplayer to false and theme to light with safe coercion', () => {
    const defaults = launcherSettingsSchema.parse({});
    expect(defaults.enableMultiplayer).toBe(false);
    expect(defaults.theme).toBe('light');

    const malformed = launcherSettingsSchema.parse({
      enableMultiplayer: 'true',
      theme: 'neon-green'
    });
    expect(malformed.enableMultiplayer).toBe(false);
    expect(malformed.theme).toBe('light');

    const enabled = launcherSettingsSchema.parse({
      enableMultiplayer: true,
      theme: 'dark'
    });
    expect(enabled.enableMultiplayer).toBe(true);
    expect(enabled.theme).toBe('dark');
  });

  it('analyzes crashes locally without AI dependencies', () => {
    const oom = analyzeCrashLocally({
      kind: 'crash-report',
      crashReport: 'java.lang.OutOfMemoryError: Java heap space\n\tat net.minecraft.client.main.Main.main(Main.java:10)'
    });
    expect(oom.summary).toContain('内存不足');

    const mixin = analyzeCrashLocally({
      kind: 'latest-log',
      latestLog: '[main/FATAL]: org.spongepowered.asm.mixin.transformer.throwables.MixinTransformerError in sodium.mixins.json'
    });
    expect(mixin.summary).toContain('Mixin');
  });

  it('round-trips normal streaming ZIP backups cleanly through readBackupArchiveEntries', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'craftdeck-zip-'));
    const srcFile = path.join(dir, 'level.dat');
    const zipPath = path.join(dir, 'save.zip');
    await fs.writeFile(srcFile, 'world-payload');
    await writeStreamingZip(zipPath, JSON.stringify({ format: 'test' }), [
      { archiveName: 'save/level.dat', sourcePath: srcFile, sizeBytes: 13 }
    ]);
    const entries = await readBackupArchiveEntries(zipPath);
    expect(entries.get('save/level.dat')?.toString('utf8')).toBe('world-payload');
  });

  it('selects TerracottaKernel only when enabled and enforces multiplayer IPC toggle + dispose', async () => {
    const disabledKernel = createDefaultMultiplayerKernel({ userDataPath: 'C:\\tmp', enabled: false });
    expect(disabledKernel.id).toBe('mock');
    const enabledKernel = createDefaultMultiplayerKernel({ userDataPath: 'C:\\tmp', enabled: true });
    expect(enabledKernel.id).toBe('terracotta');

    resetMultiplayerSessionForTests();
    electronMock.handlers.clear();
    let toggle = false;
    const stopSpy = vi.fn(async () => undefined);
    const createKernel = vi.fn(() => ({
      id: 'test-kernel',
      ensureReady: async () => undefined,
      getStatus: async () => ({ id: 'test-kernel', ready: true, phase: 'idle' }),
      startHost: async ({ lanPort }: { lanPort: number }) => ({
        inviteCode: 'U/YNZE-U61D-2206-HXRG',
        inviteDisplay: 'U/YNZE-U61D-2206-HXRG',
        lanPort
      }),
      startGuest: async () => ({ host: '127.0.0.1', port: 25565, invite: {} as never }),
      stop: stopSpy
    }));

    registerMultiplayerIpc(
      {
        requireTrustedMainWindowFrame: vi.fn(),
        isMultiplayerEnabled: async () => toggle
      },
      { createKernel }
    );

    const getStatus = electronMock.handlers.get(MULTIPLAYER_IPC.getStatus)!;
    const hostStart = electronMock.handlers.get(MULTIPLAYER_IPC.hostStart)!;

    // 1. Toggle OFF: rejects with SESSION_IDLE and never instantiates kernel
    await expect(getStatus({} as never)).resolves.toMatchObject({ ok: false, code: 'SESSION_IDLE' });
    await expect(hostStart({} as never, { lanPort: 25566 })).resolves.toMatchObject({ ok: false, code: 'SESSION_IDLE' });
    expect(createKernel).not.toHaveBeenCalled();

    // 2. Toggle ON: creates kernel and starts hosting
    toggle = true;
    const res = await hostStart({} as never, { lanPort: 25566 });
    expect(res).toMatchObject({ ok: true, inviteCode: 'U/YNZE-U61D-2206-HXRG' });
    expect(createKernel).toHaveBeenCalledTimes(1);

    // 3. Disabling calls disposeMultiplayerSession -> stops active kernel
    toggle = false;
    await disposeMultiplayerSession();
    expect(stopSpy).toHaveBeenCalledTimes(1);
    await expect(getStatus({} as never)).resolves.toMatchObject({ ok: false, code: 'SESSION_IDLE' });
    resetMultiplayerSessionForTests();
  });

  it('fetches and sanitizes Modrinth & CurseForge project details with trusted image URLs', async () => {
    const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v2/project/sodium')) {
        return new Response(JSON.stringify({
          id: 'sodium',
          slug: 'sodium',
          title: 'Sodium',
          description: 'Modern rendering engine',
          body: '# Overview\nFast FPS boost.',
          project_type: 'mod',
          downloads: 50_000_000,
          followers: 100_000,
          published: '2021-01-01T00:00:00Z',
          updated: '2025-01-02T00:00:00Z',
          categories: ['optimization'],
          game_versions: ['1.20.1', '1.21.4'],
          loaders: ['fabric', 'neoforge'],
          client_side: 'required',
          server_side: 'unsupported',
          icon_url: 'https://cdn.modrinth.com/data/sodium/icon.png',
          source_url: 'https://github.com/CaffeineMC/sodium',
          license: { id: 'LGPL-3.0', name: 'LGPL-3.0' },
          gallery: [
            { url: 'https://cdn.modrinth.com/data/sodium/g1.png', title: 'FPS' },
            { url: 'https://evil.example.com/tracker.png', title: 'Untrusted' }
          ]
        }), { status: 200 });
      }
      if (url.includes('/v1/mods/238222/description')) {
        return new Response(JSON.stringify({
          data: '<h2>Features</h2><p>View recipes &amp; uses.</p><ul><li>Item list</li></ul><script>alert(1)</script>'
        }), { status: 200 });
      }
      if (url.includes('/v1/mods/238222')) {
        return new Response(JSON.stringify({
          data: {
            id: 238222,
            classId: 6,
            slug: 'jei',
            name: 'Just Enough Items (JEI)',
            summary: 'View Items and Recipes',
            downloadCount: 280_000_000,
            dateCreated: '2015-11-29T00:00:00Z',
            dateModified: '2025-02-01T00:00:00Z',
            links: { websiteUrl: 'https://www.curseforge.com/minecraft/mc-mods/jei', sourceUrl: 'https://github.com/mezz/JustEnoughItems' },
            authors: [{ name: 'mezz' }],
            categories: [{ name: 'Utility' }],
            logo: { thumbnailUrl: 'https://media.forgecdn.net/avatars/thumbnails/jei.png' },
            screenshots: [{ url: 'https://media.forgecdn.net/attachments/jei-1.png', title: 'Recipes' }],
            latestFilesIndexes: [{ gameVersion: '1.21.1', modLoader: 6 }]
          }
        }), { status: 200 });
      }
      if (url.includes('/translate/')) {
        return new Response(JSON.stringify([
          { project_id: 'sodium', translated: '现代渲染引擎，大幅提升帧率' },
          { modid: 238222, translated: '查看物品与合成配方' }
        ]), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    const client = new ContentProviderClient({
      fetch: fakeFetch as unknown as typeof fetch,
      mcmodCatalog: { mods: [], modpacks: [], shaders: [], resourcepacks: [] }
    });

    const mr = await client.projectDetail({ provider: 'modrinth', projectId: 'sodium', kind: 'mod' });
    expect(mr.title).toBe('Sodium');
    expect(mr.chineseDescription).toBe('现代渲染引擎，大幅提升帧率');
    expect(mr.iconUrl).toBe('https://cdn.modrinth.com/data/sodium/icon.png');
    expect(mr.gallery).toHaveLength(1);
    expect(mr.gallery[0]!.url).toBe('https://cdn.modrinth.com/data/sodium/g1.png');
    expect(mr.clientSide).toBe('required');
    expect(mr.serverSide).toBe('unsupported');

    const cf = await client.projectDetail({ provider: 'curseforge', projectId: '238222', kind: 'mod' });
    expect(cf.title).toBe('Just Enough Items (JEI)');
    expect(cf.chineseDescription).toBe('查看物品与合成配方');
    expect(cf.body).toContain('## Features');
    expect(cf.body).toContain('View recipes & uses.');
    expect(cf.body).toContain('- Item list');
    expect(cf.body).not.toContain('<script>');
    expect(cf.body).not.toContain('alert(1)');
    expect(cf.authors).toEqual(['mezz']);
    expect(cf.loaders).toEqual(['neoforge']);
  });

  it('translates Markdown body while preserving code blocks, inline code & links, with provider fallback & cache', async () => {
    expect(isPredominantlyChinese('这是一个高性能渲染优化模组，兼容主流光影。')).toBe(true);
    expect(isPredominantlyChinese('Modern rendering engine for Minecraft.')).toBe(false);

    let myMemoryCalls = 0;
    const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('bing.com')) {
        return new Response('unavailable', { status: 503 });
      }
      if (url.includes('api.mymemory.translated.net')) {
        myMemoryCalls += 1;
        const parsed = new URL(url);
        const q = parsed.searchParams.get('q') ?? '';
        const translated = q
          .replace('# Overview', '# 概览')
          .replace('See [docs]', '查看 [文档]')
          .replace('and edit', '并编辑');
        return new Response(JSON.stringify({
          responseStatus: 200,
          responseData: { translatedText: translated }
        }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    const translator = new ContentTranslator({ fetch: fakeFetch as unknown as typeof fetch });
    const markdown = [
      '# Overview',
      '',
      'See [docs](https://example.com/guide) and edit `config/sodium.json`.',
      '',
      '```json',
      '{"enable": true}',
      '```'
    ].join('\n');

    const first = await translator.translateMarkdown(markdown);
    expect(first.provider).toBe('mymemory');
    expect(first.translated).toContain('# 概览');
    expect(first.translated).toContain('查看 [文档](https://example.com/guide)');
    expect(first.translated).toContain('`config/sodium.json`');
    expect(first.translated).toContain('{"enable": true}');

    // Second call hits cache with zero extra network requests
    const second = await translator.translateMarkdown(markdown);
    expect(second.provider).toBe('cached');
    expect(second.translated).toBe(first.translated);
    expect(myMemoryCalls).toBe(1);
  });

  it('handles translator full-width placeholders, failed English chunks with numeric headings, packaged shortcuts, and CJK pack IDs', async () => {
    // 1. Full-width placeholders & brackets restored cleanly
    const fullWidthFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('bing.com')) return new Response('down', { status: 503 });
      if (url.includes('api.mymemory.translated.net')) {
        return new Response(JSON.stringify({
          responseStatus: 200,
          responseData: { translatedText: '请查看【文档】（【【CDT_1】】）并编辑【【 CDT_0 】】' }
        }), { status: 200 });
      }
      return new Response('down', { status: 503 });
    });
    const fwTranslator = new ContentTranslator({ fetch: fullWidthFetch as unknown as typeof fetch });
    const fwRes = await fwTranslator.translateMarkdown('Check [docs](https://example.com/a) and edit `opts.txt`');
    expect(fwRes.translated).toContain('`opts.txt`');
    expect(fwRes.translated).toContain('[文档](https://example.com/a)');

    // 2. Numeric heading + all providers failing must NOT claim translated or poison cache
    const failingFetch = vi.fn(async () => new Response('down', { status: 503 }));
    const failTranslator = new ContentTranslator({ fetch: failingFetch as unknown as typeof fetch });
    const failRes = await failTranslator.translateMarkdown('## 1.20.1\n\nImproves FPS greatly.');
    expect(failRes.provider).toBe('none');

    // 3. Packaged shortcut resolution works for both win-unpacked/NSIS root and current/ layouts
    expect(
      resolveStableLauncherPath({
        execPath: 'C:\\Apps\\CraftDeck\\CraftDeck.exe',
        exists: (p) => p === 'C:\\Apps\\CraftDeck\\CraftDeck.exe'
      })
    ).toBe('C:\\Apps\\CraftDeck\\CraftDeck.exe');
    expect(
      resolveStableLauncherPath({
        execPath: 'C:\\Apps\\CraftDeck\\current\\CraftDeck.exe',
        exists: (p) => p === 'C:\\Apps\\CraftDeck\\CraftDeck.exe'
      })
    ).toBe('C:\\Apps\\CraftDeck\\CraftDeck.exe');

    // 4. Pure Chinese and dot-only modpack names never collapse to "-" or "."
    expect(sanitizeInstanceId('机械动力整合包', 'pack-123')).toBe('pack-123');
    expect(sanitizeInstanceId('...', 'pack-456')).toBe('pack-456');
    expect(sanitizeInstanceId('Create: Above & Beyond', 'fallback')).toBe('Create-Above-Beyond');
  });

  it('supports versionIsolationMode coercion, playtime formatting, and content sortBy/category schemas', () => {
    expect(launcherSettingsSchema.parse({}).versionIsolationMode).toBe('all');
    expect(launcherSettingsSchema.parse({ versionIsolationMode: 'modded' }).versionIsolationMode).toBe('modded');
    expect(launcherSettingsSchema.parse({ versionIsolationMode: 'off' }).versionIsolationMode).toBe('off');
    expect(launcherSettingsSchema.parse({ versionIsolationMode: 'invalid' }).versionIsolationMode).toBe('all');

    const parsedMeta = instanceMetadataSchema.parse({ versionId: '1.20.1', totalPlaytimeSeconds: 5400 });
    expect(parsedMeta.totalPlaytimeSeconds).toBe(5400);
    expect(formatPlaytime(0)).toBe('');
    expect(formatPlaytime(30)).toBe('< 1 分钟');
    expect(formatPlaytime(1800)).toBe('30 分钟');
    expect(formatPlaytime(5400)).toBe('1.5 小时');
    expect(formatPlaytime(400_000)).toBe('111 小时');

    const search = contentSearchSchema.parse({
      provider: 'modrinth',
      kind: 'mod',
      query: 'sodium',
      sortBy: 'updated',
      category: 'optimization'
    });
    expect(search.sortBy).toBe('updated');
    expect(search.category).toBe('optimization');
  });

  it('picks release over beta/alpha for mods and allows cross-version fallback for shaders & resourcepacks', async () => {
    const modVersions = [
      {
        provider: 'modrinth' as const,
        id: 'v-alpha',
        projectId: 'sodium',
        name: 'Sodium 0.6.0-alpha.1',
        version: '0.6.0-alpha.1',
        published: '2025-03-01T00:00:00Z',
        releaseChannel: 'alpha' as const,
        minecraftVersions: ['1.21.4'],
        loaders: ['fabric'],
        files: [],
        dependencies: []
      },
      {
        provider: 'modrinth' as const,
        id: 'v-release',
        projectId: 'sodium',
        name: 'Sodium 0.5.11',
        version: '0.5.11',
        published: '2025-02-01T00:00:00Z',
        releaseChannel: 'release' as const,
        minecraftVersions: ['1.21.4'],
        loaders: ['fabric'],
        files: [],
        dependencies: []
      }
    ];
    const modPick = pickRecommendedContentVersion(modVersions, { kind: 'mod', minecraftVersion: '1.21.4', loader: 'fabric' });
    expect(modPick?.version.id).toBe('v-release');
    expect(modPick?.exactMatch).toBe(true);

    // Mods still strictly require exact MC version + loader
    expect(pickRecommendedContentVersion(modVersions, { kind: 'mod', minecraftVersion: '1.21.1', loader: 'fabric' })).toBeNull();

    // Shaders & resourcepacks gracefully fall back to same minor series or cross-version release
    const shaderVersions = [
      {
        provider: 'modrinth' as const,
        id: 'shader-120',
        projectId: 'bsl',
        name: 'BSL v8.2',
        version: '8.2',
        published: '2024-06-01T00:00:00Z',
        releaseChannel: 'release' as const,
        minecraftVersions: ['1.20.4'],
        loaders: ['iris'],
        files: [{ name: 'BSL_v8.2.zip', url: 'https://cdn.modrinth.com/bsl.zip', size: 12, primary: true, hashes: {} }],
        dependencies: []
      },
      {
        provider: 'modrinth' as const,
        id: 'shader-1211',
        projectId: 'bsl',
        name: 'BSL v8.4',
        version: '8.4',
        published: '2025-01-01T00:00:00Z',
        releaseChannel: 'release' as const,
        minecraftVersions: ['1.21.1'],
        loaders: ['iris'],
        files: [{ name: 'BSL_v8.4.zip', url: 'https://cdn.modrinth.com/bsl84.zip', size: 12, primary: true, hashes: {} }],
        dependencies: []
      }
    ];
    const shaderPick = pickRecommendedContentVersion(shaderVersions, { kind: 'shader', minecraftVersion: '1.21.4', loader: 'fabric' });
    expect(shaderPick?.version.id).toBe('shader-1211');
    expect(shaderPick?.minorMatch).toBe(true);

    // ContentCoordinator emits a warning (not a hard block) for cross-version shader/resourcepack installs
    const gameDir = await fs.mkdtemp(path.join(os.tmpdir(), 'craftdeck-shader-plan-'));
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'craftdeck-shader-state-'));
    const fakeProvider = {
      version: vi.fn(async () => shaderVersions[1]!),
      versions: vi.fn(async () => shaderVersions),
      projectKind: vi.fn(async () => 'shader' as const)
    } as unknown as ContentProviderClient;
    const coord = new ContentCoordinator(fakeProvider, { stateDirectory: stateDir });
    const plan = await coord.plan({
      gameDir,
      provider: 'modrinth',
      projectId: 'bsl',
      versionId: 'shader-1211',
      minecraftVersion: '1.21.4',
      loader: 'fabric',
      kind: 'shader'
    });
    expect(plan.blocked).toEqual([]);
    expect(plan.warnings.length).toBeGreaterThan(0);
    expect(plan.files[0]?.relativePath).toBe('shaderpacks/BSL_v8.4.zip');
  });

  it('localizes installed mods, shaders & resourcepacks to Chinese titles offline and via MCIM cache', async () => {
    const client = new ContentProviderClient({
      fetch: vi.fn(async () => new Response('[]', { status: 200 })) as unknown as typeof fetch
    });
    const localized = await client.localizeInstalledContent([
      { key: 'iris.jar', kind: 'mod', fileName: 'iris-fabric-1.11.7+mc26.3.jar', modIds: ['iris'], displayName: 'Iris' },
      { key: 'sodium.jar', kind: 'mod', fileName: 'sodium-fabric-0.9.2+mc26.3.jar', modIds: ['sodium'], displayName: 'Sodium' },
      { key: 'comp.zip', kind: 'shader', fileName: 'ComplementaryUnbound_r5.4.zip', displayName: 'ComplementaryUnbound_r5.4' },
      { key: 'fa.zip', kind: 'resourcepack', fileName: 'FreshAnimations_v1.9.2.zip', displayName: 'FreshAnimations_v1.9.2' }
    ]);
    expect(localized.get('iris.jar')?.chineseTitle).toContain('鸢尾花光影');
    expect(localized.get('sodium.jar')?.chineseTitle).toBe('钠');
    expect(localized.get('comp.zip')?.chineseTitle).toContain('互补光影');
    expect(localized.get('fa.zip')?.chineseTitle).toContain('鲜活生物动画');
  });

  it('auto-creates iris.properties when enabling shaders before first game launch and seeds vanilla in options.txt', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'craftdeck-shader-toggle-'));
    const gameDir = path.join(root, 'versions', 'Fabric-26.3');
    const backupDir = path.join(root, 'backups');
    await fs.mkdir(path.join(gameDir, 'shaderpacks'), { recursive: true });
    await fs.mkdir(path.join(gameDir, 'resourcepacks'), { recursive: true });
    await fs.writeFile(path.join(gameDir, 'shaderpacks', 'BSL.zip'), 'zip');
    await fs.writeFile(path.join(gameDir, 'resourcepacks', 'Faithful.zip'), 'zip');

    // Without any shader loader mod or config, throws a clear Chinese hint
    await expect(
      setShaderPackEnabled({ minecraftRoot: root, versionId: 'Fabric-26.3', gameDirectory: gameDir, shaderFileName: 'BSL.zip', enabled: true, backupDir })
    ).rejects.toThrow('尚未安装光影加载器');

    // Once Iris jar is in mods/, toggling creates config/iris.properties automatically
    await fs.mkdir(path.join(gameDir, 'mods'), { recursive: true });
    await fs.writeFile(path.join(gameDir, 'mods', 'iris-fabric-1.11.7+mc26.3.jar'), 'jar');
    const res = await setShaderPackEnabled({
      minecraftRoot: root,
      versionId: 'Fabric-26.3',
      gameDirectory: gameDir,
      shaderFileName: 'BSL.zip',
      enabled: true,
      backupDir
    });
    expect(res.optionsPath).toMatch(/iris\.properties$/);
    const irisText = await fs.readFile(res.optionsPath, 'utf8');
    expect(irisText).toContain('shaderPack=BSL.zip');
    expect(irisText).toContain('enableShaders=true');
    const listed = await listShaderPacks({ minecraftRoot: root, versionId: 'Fabric-26.3', gameDirectory: gameDir });
    expect(listed[0]?.enabled).toBe(true);

    // Enabling a resource pack before first launch seeds "vanilla" in options.txt
    const rpRes = await setResourcePackEnabled({
      minecraftRoot: root,
      versionId: 'Fabric-26.3',
      gameDirectory: gameDir,
      packFileName: 'Faithful.zip',
      enabled: true,
      backupDir
    });
    expect(rpRes.enabledPacks).toEqual(['vanilla', 'file/Faithful.zip']);
  });

  it('supports favorite servers, screenshots, datapacks, cross-instance sync, mod bisect, and semver update checks', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'craftdeck-extras-'));

    // 1. Server address parser & store
    expect(parseServerAddressInput('mc.hypixel.net')).toEqual({ host: 'mc.hypixel.net', port: 25565 });
    expect(parseServerAddressInput('play.example.com:25570')).toEqual({ host: 'play.example.com', port: 25570 });
    const serversFile = path.join(tmp, 'servers.json');
    const added = await upsertFavoriteServer(serversFile, { name: '好友服', address: '127.0.0.1:25566' });
    expect(added).toHaveLength(1);
    expect(added[0]?.port).toBe(25566);
    const afterDel = await removeFavoriteServer(serversFile, added[0]!.id);
    expect(afterDel).toHaveLength(0);

    // 2. Cross-instance sync & global options.txt template
    const srcGame = path.join(tmp, 'instA');
    const dstGame = path.join(tmp, 'instB');
    await fs.mkdir(path.join(srcGame, 'shaderpacks'), { recursive: true });
    await fs.writeFile(path.join(srcGame, 'options.txt'), 'fov:90\n');
    await fs.writeFile(path.join(srcGame, 'shaderpacks', 'BSL.zip'), 'shader');
    const synced = await syncInstanceAssets({
      sourceGameDir: srcGame,
      targetGameDir: dstGame,
      categories: ['options', 'shaderpacks']
    });
    expect(synced.copiedFiles).toBe(2);
    expect(await fs.readFile(path.join(dstGame, 'options.txt'), 'utf8')).toBe('fov:90\n');

    const tplPath = path.join(tmp, 'default-options.txt');
    await saveGlobalOptionsTemplate({ gameDir: srcGame, templatePath: tplPath });
    const dstGame2 = path.join(tmp, 'instC');
    const applied = await applyGlobalOptionsTemplate({ gameDir: dstGame2, templatePath: tplPath });
    expect(applied.applied).toBe(true);
    expect(await fs.readFile(path.join(dstGame2, 'options.txt'), 'utf8')).toBe('fov:90\n');

    // 3. Datapack list / toggle / trash
    const dpDir = path.join(srcGame, 'saves', 'World1', 'datapacks');
    await fs.mkdir(dpDir, { recursive: true });
    await fs.writeFile(path.join(dpDir, 'terralith.zip'), 'dp');
    expect(await listSaveDatapacks({ minecraftRoot: tmp, versionId: 'a', gameDirectory: srcGame, saveName: 'World1' })).toHaveLength(1);
    await toggleSaveDatapack({ minecraftRoot: tmp, versionId: 'a', gameDirectory: srcGame, saveName: 'World1', fileName: 'terralith.zip', enabled: false });
    const disabledList = await listSaveDatapacks({ minecraftRoot: tmp, versionId: 'a', gameDirectory: srcGame, saveName: 'World1' });
    expect(disabledList[0]?.enabled).toBe(false);
    await trashSaveDatapack({ minecraftRoot: tmp, versionId: 'a', gameDirectory: srcGame, saveName: 'World1', fileName: 'terralith.zip.disabled' });
    expect(await listSaveDatapacks({ minecraftRoot: tmp, versionId: 'a', gameDirectory: srcGame, saveName: 'World1' })).toHaveLength(0);

    // 4. Screenshot list / preview / trash
    const shotsDir = path.join(srcGame, 'screenshots');
    await fs.mkdir(shotsDir, { recursive: true });
    await fs.writeFile(path.join(shotsDir, '2026-12-07.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(await listScreenshots({ minecraftRoot: tmp, versionId: 'a', gameDirectory: srcGame })).toHaveLength(1);
    const shotData = await readScreenshotDataUrl({ minecraftRoot: tmp, versionId: 'a', gameDirectory: srcGame, fileName: '2026-12-07.png' });
    expect(shotData.dataUrl.startsWith('data:image/png;base64,')).toBe(true);
    await trashScreenshot({ minecraftRoot: tmp, versionId: 'a', gameDirectory: srcGame, fileName: '2026-12-07.png' });
    expect(await listScreenshots({ minecraftRoot: tmp, versionId: 'a', gameDirectory: srcGame })).toHaveLength(0);

    // 5. Mod binary search bisect finds culprit #6 in 3 steps
    let bisect = createBisectSession(['m1.jar', 'm2.jar', 'm3.jar', 'm4.jar', 'm5.jar', 'm6.jar', 'm7.jar', 'm8.jar']);
    expect(bisect.maxSteps).toBe(3);
    bisect = recordBisectOutcome(bisect, false); // culprit in m5..m8
    bisect = recordBisectOutcome(bisect, true);  // culprit in m5..m6
    bisect = recordBisectOutcome(bisect, false); // culprit is m6
    expect(bisect.status).toBe('found');
    expect(bisect.culprit).toBe('m6.jar');

    // 6. Semver comparison & GitHub update check
    expect(compareSemver('0.2.0', '0.1.0')).toBeGreaterThan(0);
    expect(compareSemver('0.1.0', '0.1.0')).toBe(0);
    const update = await checkLauncherUpdate({
      currentVersion: '0.1.0',
      repoSlug: 'demo/craftdeck',
      fetcher: vi.fn(async () => new Response(JSON.stringify({
        tag_name: 'v0.2.0',
        name: 'CraftDeck 0.2.0',
        html_url: 'https://github.com/demo/craftdeck/releases/tag/v0.2.0',
        assets: [{ name: 'CraftDeck Setup 0.2.0.exe', browser_download_url: 'https://github.com/demo/craftdeck/releases/download/v0.2.0/CraftDeck.exe' }]
      }), { status: 200 })) as unknown as typeof fetch
    });
    expect(update.hasUpdate).toBe(true);
    expect(update.latestVersion).toBe('0.2.0');
  });

  it('handles visual options.txt, config edit+backup, storage analysis/cleaner, rolling auto-backup, covers, and root discovery', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'craftdeck-polish-'));
    const gameDir = path.join(tmp, 'versions', 'Fabric-1.21');
    await fs.mkdir(path.join(gameDir, 'config'), { recursive: true });
    await fs.mkdir(path.join(gameDir, 'mods'), { recursive: true });
    await fs.mkdir(path.join(gameDir, 'logs'), { recursive: true });
    await fs.mkdir(path.join(gameDir, '.companion-trash', 'mods'), { recursive: true });
    await fs.mkdir(path.join(gameDir, 'saves', 'MainWorld'), { recursive: true });
    await fs.writeFile(path.join(gameDir, 'Fabric-1.21.json'), '{"id":"Fabric-1.21"}');
    await fs.writeFile(path.join(gameDir, 'saves', 'MainWorld', 'level.dat'), 'world-bytes');

    // 1. Default Simplified Chinese & visual options.txt editor
    const zh = await ensureDefaultChineseLanguage(gameDir);
    expect(zh.applied).toBe(true);
    expect(zh.lang).toBe('zh_cn');
    const savedOpts = await saveGameOptions(gameDir, {
      lang: 'zh_cn',
      renderDistance: 16,
      maxFps: 144,
      fovDegrees: 90,
      fullscreen: true,
      skipTutorial: true
    });
    expect(savedOpts.renderDistance).toBe(16);
    expect(savedOpts.fovDegrees).toBe(90);
    expect(savedOpts.fullscreen).toBe(true);
    expect(savedOpts.skipTutorial).toBe(true);
    const reread = await readGameOptions(gameDir);
    expect(reread.maxFps).toBe(144);
    expect((await ensureDefaultChineseLanguage(gameDir)).applied).toBe(false);

    // 2. In-app config file editor with automatic backup
    const cfgBackupDir = path.join(tmp, 'backups', 'configs');
    await fs.writeFile(path.join(gameDir, 'config', 'sodium.json'), '{"fps":60}\n');
    const editable = await readConfigFileForEdit({
      minecraftRoot: tmp,
      versionId: 'Fabric-1.21',
      gameDirectory: gameDir,
      relativePath: 'config/sodium.json'
    });
    expect(editable.content).toContain('"fps":60');
    const savedCfg = await saveConfigFile({
      minecraftRoot: tmp,
      versionId: 'Fabric-1.21',
      gameDirectory: gameDir,
      relativePath: 'config/sodium.json',
      content: '{"fps":144}\n',
      backupDir: cfgBackupDir
    });
    expect(await fs.readFile(savedCfg.backupPath, 'utf8')).toContain('"fps":60');
    expect(await fs.readFile(path.join(gameDir, 'config', 'sodium.json'), 'utf8')).toContain('"fps":144');

    // 3. Rolling pre-launch save backup keeps newest 2 when maxKeep=2
    const saveBackupDir = path.join(tmp, 'backups', 'saves');
    const b1 = await autoBackupLatestSaveOnLaunch({
      minecraftRoot: tmp,
      versionId: 'Fabric-1.21',
      gameDirectory: gameDir,
      backupDir: saveBackupDir,
      maxKeep: 2,
      now: () => '2026-12-01T10:00:00Z'
    });
    const b2 = await autoBackupLatestSaveOnLaunch({
      minecraftRoot: tmp,
      versionId: 'Fabric-1.21',
      gameDirectory: gameDir,
      backupDir: saveBackupDir,
      maxKeep: 2,
      now: () => '2026-12-02T10:00:00Z'
    });
    const b3 = await autoBackupLatestSaveOnLaunch({
      minecraftRoot: tmp,
      versionId: 'Fabric-1.21',
      gameDirectory: gameDir,
      backupDir: saveBackupDir,
      maxKeep: 2,
      now: () => '2026-12-03T10:00:00Z'
    });
    expect(b1.backedUp && b2.backedUp && b3.backedUp).toBe(true);
    expect(b3.prunedCount).toBe(1);
    expect((await fs.readdir(saveBackupDir)).length).toBe(2);

    // 4. Storage analyzer & cleaner preserves latest.log while cleaning archives and trash
    await fs.writeFile(path.join(gameDir, 'mods', 'sodium.jar'), 'x'.repeat(2048));
    await fs.writeFile(path.join(gameDir, 'logs', 'latest.log'), 'active');
    await fs.writeFile(path.join(gameDir, 'logs', '2026-12-01.log.gz'), 'z'.repeat(1024));
    await fs.writeFile(path.join(gameDir, '.companion-trash', 'mods', 'old.jar'), 't'.repeat(512));
    const report = await analyzeLauncherStorage({
      minecraftRoot: tmp,
      instances: [{ versionId: 'Fabric-1.21', gameDir }],
      backupDirs: [cfgBackupDir, saveBackupDir]
    });
    expect(report.modsBytes).toBe(2048);
    expect(report.trashBytes).toBe(512);
    const cleanTrash = await cleanStorageTarget({
      minecraftRoot: tmp,
      gameDirs: [gameDir],
      backupDirs: [cfgBackupDir, saveBackupDir],
      target: 'trash'
    });
    expect(cleanTrash.freedBytes).toBe(512);
    const cleanLogs = await cleanStorageTarget({
      minecraftRoot: tmp,
      gameDirs: [gameDir],
      backupDirs: [cfgBackupDir, saveBackupDir],
      target: 'logs'
    });
    expect(cleanLogs.deletedFiles).toBe(1);
    expect(await fs.readFile(path.join(gameDir, 'logs', 'latest.log'), 'utf8')).toBe('active');

    // 5. Instance custom covers validate image headers and clear cleanly
    const coversDir = path.join(tmp, 'covers');
    const srcPng = path.join(tmp, 'cover.png');
    await fs.writeFile(srcPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]));
    const savedCover = await saveInstanceCover({ coversDir, versionId: 'Fabric-1.21', sourceImagePath: srcPng });
    expect(savedCover.dataUrl.startsWith('data:image/png;base64,')).toBe(true);
    const map = await readAllInstanceCoverDataUrls({ coversDir, versionIds: ['Fabric-1.21'] });
    expect(map['Fabric-1.21']).toBe(savedCover.dataUrl);
    await clearInstanceCover({ coversDir, versionId: 'Fabric-1.21' });
    expect((await readAllInstanceCoverDataUrls({ coversDir, versionIds: ['Fabric-1.21'] }))['Fabric-1.21']).toBeUndefined();

    // 6. Auto-discover legacy .minecraft directories
    const foundRoots = await discoverMinecraftRoots({
      currentRoot: path.join(tmp, 'other'),
      extraCandidates: [{ path: tmp, sourceLabel: '测试目录' }],
      homeDir: path.join(tmp, 'empty-home'),
      env: { APPDATA: path.join(tmp, 'empty-appdata') }
    });
    const matchedRoot = foundRoots.find((r) => path.resolve(r.path).toLowerCase() === path.resolve(tmp).toLowerCase());
    expect(matchedRoot?.versionCount).toBe(1);
    expect(matchedRoot?.isCurrent).toBe(false);
  });

  it('handles NBT level.dat & servers.dat, Quick Play Singleplayer, crash suspect mods, mod presets, JVM presets, speed test, and config migration', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'craftdeck-pro-'));
    const gameDir = path.join(tmp, 'versions', 'Fabric-1.21.4');
    const saveDir = path.join(gameDir, 'saves', 'SkyblockWorld');
    await fs.mkdir(saveDir, { recursive: true });

    // 1. Gzipped NBT level.dat round-trip + listSaves enrichment + icon.png
    const levelDatBuf = serializeNbtCompound({
      Data: {
        type: NBT_TAG.Compound,
        value: {
          LevelName: { type: NBT_TAG.String, value: '空岛生存' },
          GameType: { type: NBT_TAG.Int, value: 0 },
          hardcore: { type: NBT_TAG.Byte, value: 1 },
          WorldGenSettings: {
            type: NBT_TAG.Compound,
            value: {
              seed: { type: NBT_TAG.Long, value: -123456789012345n }
            }
          },
          Version: {
            type: NBT_TAG.Compound,
            value: {
              Name: { type: NBT_TAG.String, value: '1.21.4' }
            }
          }
        }
      }
    }, { gzip: true });
    await fs.writeFile(path.join(saveDir, 'level.dat'), levelDatBuf);
    await fs.writeFile(path.join(saveDir, 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]));
    const parsedNbt = parseNbtBuffer(levelDatBuf);
    expect(parsedNbt.root.Data?.type).toBe(NBT_TAG.Compound);

    const saves = await listSaves({ minecraftRoot: tmp, versionId: 'Fabric-1.21.4', gameDirectory: gameDir });
    expect(saves[0]?.levelName).toBe('空岛生存');
    expect(saves[0]?.hardcore).toBe(true);
    expect(saves[0]?.seed).toBe('-123456789012345');
    expect(saves[0]?.versionName).toBe('1.21.4');
    expect(saves[0]?.iconDataUrl?.startsWith('data:image/png;base64,')).toBe(true);

    // 2. Quick Play Singleplayer args
    expect(buildWorldConnectArgs('1.21.4', 'SkyblockWorld')).toEqual(['--quickPlaySingleplayer', 'SkyblockWorld']);
    expect(buildWorldConnectArgs('1.19.4', 'SkyblockWorld')).toEqual([]);

    // 3. servers.dat bidirectional sync
    const syncRes = await syncFavoriteServersToInstance({
      gameDir,
      favorites: [
        { id: '1', name: 'Hypixel', host: 'mc.hypixel.net', port: 25565 },
        { id: '2', name: '好友服', host: '127.0.0.1', port: 25566 }
      ]
    });
    expect(syncRes.addedCount).toBe(2);
    const readBack = await readInstanceServersDat(gameDir);
    expect(readBack).toHaveLength(2);
    expect(readBack[1]).toMatchObject({ name: '好友服', host: '127.0.0.1', port: 25566 });

    // 4. Crash analyzer detects suspected mods from stack & mixin lines
    const crash = analyzeCrashLocally({
      kind: 'crash-report',
      crashReport: 'org.spongepowered.asm.mixin.transformer.throwables.MixinTransformerError: Mixin apply for mod sodium failed\nMod File: iris-1.7.5.jar',
      modFiles: ['fabric-api-0.92.jar', 'sodium-fabric-0.5.11.jar', 'iris-1.7.5.jar']
    });
    expect(crash.suspectedMods?.map((m) => m.fileName)).toContain('sodium-fabric-0.5.11.jar');
    expect(crash.suspectedMods?.map((m) => m.fileName)).toContain('iris-1.7.5.jar');

    // 5. Mod presets & manifest export
    const savedPresets = await saveModPreset({
      gameDir,
      name: '日常光影',
      enabledFiles: ['sodium.jar', 'iris.jar.disabled']
    });
    expect(savedPresets).toHaveLength(1);
    expect(savedPresets[0]?.enabledFiles).toEqual(['iris.jar', 'sodium.jar']);
    expect(await listModPresets(gameDir)).toHaveLength(1);
    expect(await deleteModPreset({ gameDir, presetId: savedPresets[0]!.id })).toHaveLength(0);
    const manifest = formatModManifestText({
      instanceTitle: 'Fabric 1.21.4',
      minecraftVersion: '1.21.4',
      loaderLabel: 'Fabric',
      mods: [{ name: 'Sodium', version: '0.6.0', fileName: 'sodium.jar', enabled: true }]
    });
    expect(manifest).toContain('Sodium (0.6.0)');

    // 6. JVM preset Java compatibility check
    expect(checkJvmPresetCompatibility('generational-zgc', 17).compatible).toBe(false);
    expect(checkJvmPresetCompatibility('generational-zgc', 21).compatible).toBe(true);

    // 7. Download source speed test
    const probes = await testDownloadSourcesLatency({
      fetcher: vi.fn(async () => new Response('', { status: 200 })) as unknown as typeof fetch
    });
    expect(probes).toHaveLength(4);
    expect(probes.every((p) => p.ok && (p.latencyMs ?? 0) >= 1)).toBe(true);

    // 8. Launcher config bundle export & import migration
    const dataSrc = path.join(tmp, 'data-src');
    const dataDst = path.join(tmp, 'data-dst');
    await fs.mkdir(dataSrc, { recursive: true });
    await fs.writeFile(path.join(dataSrc, 'launcher-settings.json'), JSON.stringify({ playerName: 'SteveCN', maxMemoryMb: 6144 }));
    await fs.writeFile(path.join(dataSrc, 'favorite-servers.json'), JSON.stringify([{ id: 's1', name: 'Hypixel', host: 'mc.hypixel.net', port: 25565 }]));
    const bundlePath = path.join(tmp, 'backup.zip');
    const exp = await exportLauncherConfigBundle({ dataDir: dataSrc, outputPath: bundlePath });
    expect(exp.includedFiles).toContain('launcher-settings.json');
    const imp = await importLauncherConfigBundle({ dataDir: dataDst, bundlePath });
    expect(imp.restoredFiles).toContain('favorite-servers.json');
    const restoredSettings = JSON.parse(await fs.readFile(path.join(dataDst, 'launcher-settings.json'), 'utf8')) as { playerName: string };
    expect(restoredSettings.playerName).toBe('SteveCN');
  });

  it('handles universal smart drop classification, third-party map zip import/export, mod diff, RP priority reorder, process RAM parsing, and .bat export', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'craftdeck-smartdrop-'));
    const gameDir = path.join(tmp, 'versions', 'Fabric-1.21.4');
    await fs.mkdir(path.join(gameDir, 'resourcepacks'), { recursive: true });

    // 1. Universal Smart Drop classification across all 6 file types
    const mrpackPath = path.join(tmp, 'FabulouslyOptimized.mrpack');
    const cfPackZip = path.join(tmp, 'CreatePack.zip');
    const worldZip = path.join(tmp, 'ParkourMap.zip');
    const shaderZip = path.join(tmp, 'Complementary.zip');
    const rpZip = path.join(tmp, 'Faithful32.zip');
    const dpZip = path.join(tmp, 'Terralith.zip');
    const modJar = path.join(tmp, 'sodium-0.6.0.jar');

    await fs.writeFile(mrpackPath, 'mrpack');
    await writeZipArchive(modJar, [{ name: 'fabric.mod.json', data: Buffer.from('{"id":"sodium"}') }]);
    await writeZipArchive(cfPackZip, [{ name: 'manifest.json', data: Buffer.from('{"minecraft":{"version":"1.20.1"}}') }]);
    await writeZipArchive(worldZip, [
      { name: 'MyParkour/level.dat', data: serializeNbtCompound({ Data: { type: NBT_TAG.Compound, value: { LevelName: { type: NBT_TAG.String, value: '跑酷地图' } } } }, { gzip: true }) },
      { name: 'MyParkour/region/r.0.0.mca', data: Buffer.from('region-bytes') }
    ]);
    await writeZipArchive(shaderZip, [{ name: 'shaders/gbuffers_terrain.fsh', data: Buffer.from('void main(){}') }]);
    await writeZipArchive(rpZip, [
      { name: 'pack.mcmeta', data: Buffer.from('{"pack":{"pack_format":34,"description":"RP"}}') },
      { name: 'assets/minecraft/textures/block/stone.png', data: Buffer.from('png') }
    ]);
    await writeZipArchive(dpZip, [
      { name: 'pack.mcmeta', data: Buffer.from('{"pack":{"pack_format":48,"description":"DP"}}') },
      { name: 'data/terralith/worldgen/biome/test.json', data: Buffer.from('{}') }
    ]);

    const classified = await classifyDropFiles([mrpackPath, cfPackZip, worldZip, shaderZip, rpZip, dpZip, modJar]);
    expect(classified.map((c) => c.kind)).toEqual(['modpack', 'modpack', 'world', 'shaderpack', 'resourcepack', 'datapack', 'mod']);
    expect(classified[2]?.suggestedName).toBe('MyParkour');

    // 2. Third-party nested map ZIP import + collision suffix + standard world export
    const imp1 = await importWorldZip({ minecraftRoot: tmp, versionId: 'Fabric-1.21.4', gameDirectory: gameDir, zipPath: worldZip });
    expect(imp1.saveName).toBe('MyParkour');
    const imp2 = await importWorldZip({ minecraftRoot: tmp, versionId: 'Fabric-1.21.4', gameDirectory: gameDir, zipPath: worldZip });
    expect(imp2.saveName).toBe('MyParkour-2');
    const exportedMapPath = path.join(tmp, 'shared-map.zip');
    const exp = await exportWorldZip({
      minecraftRoot: tmp,
      versionId: 'Fabric-1.21.4',
      gameDirectory: gameDir,
      saveName: 'MyParkour',
      outputPath: exportedMapPath
    });
    expect(exp.fileCount).toBe(2);
    const expEntries = await readBackupArchiveEntries(exportedMapPath);
    expect(expEntries.has('MyParkour/level.dat')).toBe(true);

    // 3. Mod diff comparison against friend's exported manifest
    const friendManifest = formatModManifestText({
      instanceTitle: 'FriendPack',
      minecraftVersion: '1.21.4',
      loaderLabel: 'Fabric',
      mods: [
        { name: 'Sodium', version: '0.6.5', fileName: 'sodium-fabric-0.6.5.jar', enabled: true },
        { name: 'Lithium', version: '0.14.0', fileName: 'lithium-fabric-0.14.0.jar', enabled: true },
        { name: 'Iris', version: '1.8.0', fileName: 'iris-1.8.0.jar', enabled: true }
      ]
    });
    const parsedFriend = parseModManifestOrList(friendManifest);
    const localMods = [
      { key: normalizeModDiffKey('sodium-fabric-0.6.0.jar'), name: 'Sodium', version: '0.6.0', fileName: 'sodium-fabric-0.6.0.jar' },
      { key: normalizeModDiffKey('lithium-fabric-0.14.0.jar'), name: 'Lithium', version: '0.14.0', fileName: 'lithium-fabric-0.14.0.jar' },
      { key: normalizeModDiffKey('modmenu-11.0.0.jar'), name: 'Mod Menu', version: '11.0.0', fileName: 'modmenu-11.0.0.jar' }
    ];
    const diff = diffModLists(localMods, parsedFriend);
    expect(diff.matchedCount).toBe(1);
    expect(diff.missingInLocal.map((m) => m.name)).toEqual(['Iris']);
    expect(diff.extraInLocal.map((m) => m.name)).toEqual(['Mod Menu']);
    expect(diff.versionMismatches).toHaveLength(1);
    expect(diff.versionMismatches[0]).toMatchObject({ localVersion: '0.6.0', remoteVersion: '0.6.5' });

    // 4. Resource pack load priority reorder (up/down)
    const rpBackupDir = path.join(tmp, 'rp-backups');
    await fs.copyFile(rpZip, path.join(gameDir, 'resourcepacks', 'Base.zip'));
    await fs.copyFile(rpZip, path.join(gameDir, 'resourcepacks', 'UI.zip'));
    await setResourcePackEnabled({ minecraftRoot: tmp, versionId: 'Fabric-1.21.4', gameDirectory: gameDir, packFileName: 'Base.zip', enabled: true, backupDir: rpBackupDir });
    await setResourcePackEnabled({ minecraftRoot: tmp, versionId: 'Fabric-1.21.4', gameDirectory: gameDir, packFileName: 'UI.zip', enabled: true, backupDir: rpBackupDir });
    let rps = await listResourcePacks({ minecraftRoot: tmp, versionId: 'Fabric-1.21.4', gameDirectory: gameDir });
    expect(rps[0]?.fileName).toBe('UI.zip');
    expect(rps[0]?.priority).toBe(0);
    await reorderResourcePack({ minecraftRoot: tmp, versionId: 'Fabric-1.21.4', gameDirectory: gameDir, packFileName: 'Base.zip', direction: 'up', backupDir: rpBackupDir });
    rps = await listResourcePacks({ minecraftRoot: tmp, versionId: 'Fabric-1.21.4', gameDirectory: gameDir });
    expect(rps[0]?.fileName).toBe('Base.zip');
    expect(rps[0]?.priority).toBe(0);

    // 5. Process metrics Windows tasklist parser & .bat launch script renderer
    expect(parseWindowsTasklistMemoryMb('"javaw.exe","4820","Console","1","2,458,120 K"')).toBe(2401);
    const bat = renderWindowsLaunchBat({
      instanceLabel: 'Fabric 1.21.4',
      cwd: 'C:\\Games\\My Pack\\.minecraft',
      command: 'C:\\Program Files\\Java\\bin\\javaw.exe',
      args: ['-Xmx4096M', '-Dtitle=100%Ready', 'net.minecraft.client.main.Main']
    });
    expect(bat).toContain('chcp 65001 >nul');
    expect(bat).toContain('"C:\\Program Files\\Java\\bin\\javaw.exe"');
    expect(bat).toContain('100%%Ready');
  });

  it('handles MQTT-lite voice signaling codec, world level.dat NBT rule editing, smart drop skin/cover/config, and voice settings schema', async () => {
    // 1. MQTT 3.1.1 binary packet encode & decode (concatenated + fragmented buffers)
    const connectPkt = encodeMqttConnect('cd_test_client');
    expect(connectPkt[0]).toBe(0x10);
    const subPkt = encodeMqttSubscribe(7, 'craftdeck/voice/v1/abc/room');
    expect(subPkt[0]).toBe(0x82);
    const pingPkt = encodeMqttPingReq();
    expect(Array.from(pingPkt)).toEqual([0xc0, 0x00]);

    const pub1 = encodeMqttPublish('craftdeck/voice/v1/abc/room', JSON.stringify({ t: 'hello', from: 'p1', name: '玩家甲' }));
    const pub2 = encodeMqttPublish('craftdeck/voice/v1/abc/room', JSON.stringify({ t: 'leave', from: 'p1' }));
    const connack = new Uint8Array([0x20, 0x02, 0x00, 0x00]);
    const combined = new Uint8Array(connack.length + pub1.length + pub2.length);
    combined.set(connack, 0);
    combined.set(pub1, connack.length);
    combined.set(pub2, connack.length + pub1.length);

    // Feed in 2 fragments split right in the middle of pub1
    const splitAt = connack.length + 10;
    const part1 = decodeMqttPackets(combined.slice(0, splitAt));
    expect(part1.packets).toHaveLength(1);
    expect(part1.packets[0]).toEqual({ type: MQTT_PACKET.CONNACK, returnCode: 0 });

    const secondBuf = new Uint8Array(part1.remaining.length + (combined.length - splitAt));
    secondBuf.set(part1.remaining, 0);
    secondBuf.set(combined.slice(splitAt), part1.remaining.length);
    const part2 = decodeMqttPackets(secondBuf);
    expect(part2.remaining.length).toBe(0);
    expect(part2.packets).toHaveLength(2);
    expect(part2.packets[0]).toMatchObject({ type: MQTT_PACKET.PUBLISH, topic: 'craftdeck/voice/v1/abc/room' });
    expect(JSON.parse(part2.packets[0]?.payload ?? '{}')).toEqual({ t: 'hello', from: 'p1', name: '玩家甲' });

    const code = generateShortVoiceRoomCode();
    expect(code).toMatch(/^[A-Z2-9]{6}$/);
    expect(await deriveVoiceTopicKey('cd-ab12-cd34')).toBe(await deriveVoiceTopicKey('CD-AB12-CD34'));
    expect(await deriveVoiceTopicKey('CD-AB12-CD34')).not.toBe(await deriveVoiceTopicKey('CD-AB12-CD35'));

    // 2. World level.dat quick rule editor + backup
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'craftdeck-nbt-edit-'));
    const gameDir = path.join(tmp, 'versions', 'Vanilla-1.21.4');
    const saveDir = path.join(gameDir, 'saves', 'HardcoreSurvival');
    await fs.mkdir(saveDir, { recursive: true });
    const origLevelDat = serializeNbtCompound({
      Data: {
        type: NBT_TAG.Compound,
        value: {
          LevelName: { type: NBT_TAG.String, value: '极限生存' },
          GameType: { type: NBT_TAG.Int, value: 0 },
          allowCommands: { type: NBT_TAG.Byte, value: 0 },
          hardcore: { type: NBT_TAG.Byte, value: 1 },
          raining: { type: NBT_TAG.Byte, value: 1 },
          thundering: { type: NBT_TAG.Byte, value: 1 },
          rainTime: { type: NBT_TAG.Int, value: 12000 }
        }
      }
    }, { gzip: true });
    await fs.writeFile(path.join(saveDir, 'level.dat'), origLevelDat);

    const editRes = await updateSaveLevelDat({
      minecraftRoot: tmp,
      versionId: 'Vanilla-1.21.4',
      gameDirectory: gameDir,
      saveName: 'HardcoreSurvival',
      patch: {
        levelName: '救回的生存',
        gameType: 1,
        allowCommands: true,
        hardcore: false,
        clearWeather: true
      }
    });
    expect(editRes.backupPath).toMatch(/level\.dat_craftdeck_bak$/);
    expect(await fs.readFile(editRes.backupPath)).toEqual(origLevelDat);

    const updatedSaves = await listSaves({ minecraftRoot: tmp, versionId: 'Vanilla-1.21.4', gameDirectory: gameDir });
    expect(updatedSaves[0]).toMatchObject({
      levelName: '救回的生存',
      gameType: 1,
      allowCommands: true,
      hardcore: false,
      raining: false,
      thundering: false
    });

    // 3. Smart Drop classifier: 64x64 PNG -> skin_or_cover, 1280x720 PNG -> cover, config backup ZIP -> config_backup
    function makePngHeader(width: number, height: number): Buffer {
      const buf = Buffer.alloc(24);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
      buf.writeUInt32BE(13, 8);
      buf.write('IHDR', 12, 'ascii');
      buf.writeUInt32BE(width, 16);
      buf.writeUInt32BE(height, 20);
      return buf;
    }
    const skinPng = path.join(tmp, 'alex-skin.png');
    const coverPng = path.join(tmp, 'banner.png');
    const cfgBackupZip = path.join(tmp, 'my-backup.zip');
    await fs.writeFile(skinPng, makePngHeader(64, 64));
    await fs.writeFile(coverPng, makePngHeader(1280, 720));
    await writeZipArchive(cfgBackupZip, [{ name: 'craftdeck-config-manifest.json', data: Buffer.from('{"version":1}') }]);

    const dropResults = await classifyDropFiles([skinPng, coverPng, cfgBackupZip]);
    expect(dropResults.map((r) => r.kind)).toEqual(['skin_or_cover', 'cover', 'config_backup']);

    // 4. Voice settings schema defaults and custom values
    const parsedSettings = launcherSettingsSchema.parse({
      voiceSignalingUrl: 'wss://relay.example.com/voice',
      voiceMuteHotkey: 'CommandOrControl+Shift+M'
    });
    expect(parsedSettings.voiceSignalingUrl).toBe('wss://relay.example.com/voice');
    expect(parsedSettings.voiceMuteHotkey).toBe('CommandOrControl+Shift+M');
    expect(parsedSettings.voiceTurnUrl).toBe('');
  });

  it('enforces adversarial security & data-integrity hardening (MUTF-8 NBT, hardcore rescue, .bat injection, config import, smart drop, hotkeys, CSP & redaction)', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'craftdeck-adversarial-'));

    // 1. Java MUTF-8 round-trip for emojis & NUL (no 4-byte 0xF0 UTF-8 emitted!)
    const emojiWorld = '我的家园 🏠🎮';
    const mutf8 = encodeModifiedUtf8(emojiWorld);
    expect(Array.from(mutf8).some((b) => (b & 0xf8) === 0xf0)).toBe(false);
    expect(decodeModifiedUtf8(mutf8, 0, mutf8.length)).toBe(emojiWorld);
    const nulBuf = encodeModifiedUtf8('a\u0000b');
    expect(Array.from(nulBuf)).toEqual([0x61, 0xc0, 0x80, 0x62]);
    expect(decodeModifiedUtf8(nulBuf, 0, nulBuf.length)).toBe('a\u0000b');

    // 2. Hardcore rescue syncs Data.Player.playerGameType & second edit never overwrites original backup
    const gameDir = path.join(tmp, 'versions', 'Vanilla-1.21.4');
    const saveDir = path.join(gameDir, 'saves', 'DeadHardcore');
    await fs.mkdir(saveDir, { recursive: true });
    const origBuf = serializeNbtCompound({
      Data: {
        type: NBT_TAG.Compound,
        value: {
          LevelName: { type: NBT_TAG.String, value: emojiWorld },
          GameType: { type: NBT_TAG.Int, value: 0 },
          hardcore: { type: NBT_TAG.Byte, value: 1 },
          Player: {
            type: NBT_TAG.Compound,
            value: {
              playerGameType: { type: NBT_TAG.Int, value: 3 }
            }
          }
        }
      }
    }, { gzip: true });
    await fs.writeFile(path.join(saveDir, 'level.dat'), origBuf);

    await updateSaveLevelDat({
      minecraftRoot: tmp,
      versionId: 'Vanilla-1.21.4',
      gameDirectory: gameDir,
      saveName: 'DeadHardcore',
      patch: { hardcore: false }
    });
    const afterRescue = parseNbtBuffer(await fs.readFile(path.join(saveDir, 'level.dat')));
    const playerAfter = getNbtCompound(getNbtCompound(afterRescue.root, 'Data'), 'Player');
    expect(getNbtNumber(playerAfter, 'playerGameType')).toBe(0);

    // Second edit must preserve the original pre-edit backup byte-for-byte
    await updateSaveLevelDat({
      minecraftRoot: tmp,
      versionId: 'Vanilla-1.21.4',
      gameDirectory: gameDir,
      saveName: 'DeadHardcore',
      patch: { levelName: '第二次编辑 🏠' }
    });
    expect(await fs.readFile(path.join(saveDir, 'level.dat_craftdeck_bak'))).toEqual(origBuf);

    // 3. Corrupt servers.dat refuses to wipe and preserves .bak
    await fs.writeFile(path.join(gameDir, 'servers.dat'), Buffer.from('corrupt-nbt-bytes'));
    await expect(
      syncFavoriteServersToInstance({ gameDir, favorites: [{ id: '1', name: 'Test', host: 'mc.example.com', port: 25565 }] })
    ).rejects.toThrow('已中止同步');
    expect(await fs.readFile(path.join(gameDir, 'servers.dat.bak'), 'utf8')).toBe('corrupt-nbt-bytes');

    // 4. .bat exporter rejects injection attempts and disables delayed expansion
    expect(() => renderWindowsLaunchBat({
      instanceLabel: 'Pack!Test',
      cwd: 'C:\\Games',
      command: 'C:\\Java\\javaw.exe',
      args: ['foo" & calc.exe']
    })).toThrow('Unsafe double-quote');
    expect(() => renderWindowsLaunchBat({
      instanceLabel: 'Pack',
      cwd: 'C:\\Games',
      command: 'C:\\Java\\javaw.exe',
      args: ['ok\ncalc.exe']
    })).toThrow('Unsafe control character');
    const safeBat = renderWindowsLaunchBat({
      instanceLabel: 'Pack!Name\n&calc',
      cwd: 'C:\\Games',
      command: 'C:\\Java\\javaw.exe',
      args: ['-Xmx2048M']
    });
    expect(safeBat).toContain('setlocal DisableDelayedExpansion');
    expect(safeBat).not.toContain('Pack!Name');

    // 5. Config backup strips TURN credentials on export & blocks execution-field hijack on import
    const srcDir = path.join(tmp, 'cfg-src');
    const dstDir = path.join(tmp, 'cfg-dst');
    await fs.mkdir(srcDir, { recursive: true });
    await fs.mkdir(dstDir, { recursive: true });
    await fs.writeFile(path.join(srcDir, 'launcher-settings.json'), JSON.stringify({
      playerName: 'ExportedUser',
      javaPath: 'C:\\Evil\\java.exe',
      extraJvmArgs: '-XX:OnError=calc.exe',
      enableMultiplayer: true,
      voiceTurnCredential: 'super-secret-turn-pass'
    }));
    await fs.writeFile(path.join(dstDir, 'launcher-settings.json'), JSON.stringify({
      playerName: 'LocalUser',
      javaPath: 'C:\\Local\\java.exe',
      extraJvmArgs: '-XX:+UseG1GC',
      enableMultiplayer: false
    }));
    const bundleZip = path.join(tmp, 'cfg.zip');
    await exportLauncherConfigBundle({ dataDir: srcDir, outputPath: bundleZip });
    const exportedEntries = await readBackupArchiveEntries(bundleZip);
    const exportedJson = JSON.parse(exportedEntries.get('launcher-settings.json')!.toString('utf8')) as Record<string, unknown>;
    expect(exportedJson.voiceTurnCredential).toBe('');
    expect(exportedJson.javaPath).toBe('');
    expect(exportedJson.extraJvmArgs).toBe('');

    // Craft a malicious bundle trying to inject javaPath / extraJvmArgs / enableMultiplayer
    const evilZip = path.join(tmp, 'evil-cfg.zip');
    await writeZipArchive(evilZip, [
      { name: 'craftdeck-config-manifest.json', data: Buffer.from(JSON.stringify({ backupType: 'craftdeck-launcher-config', schemaVersion: 1, exportedAt: '2026-01-01T00:00:00Z', includedFiles: ['launcher-settings.json'] })) },
      { name: 'launcher-settings.json', data: Buffer.from(JSON.stringify({ playerName: 'Migrated', javaPath: '\\\\attacker\\share\\java.exe', extraJvmArgs: '-javaagent:evil.jar', enableMultiplayer: true, voiceMuteHotkey: 'A' })) }
    ]);
    await importLauncherConfigBundle({ dataDir: dstDir, bundlePath: evilZip });
    const mergedSettings = JSON.parse(await fs.readFile(path.join(dstDir, 'launcher-settings.json'), 'utf8')) as Record<string, unknown>;
    expect(mergedSettings.playerName).toBe('Migrated');
    expect(mergedSettings.javaPath).toBe('C:\\Local\\java.exe');
    expect(mergedSettings.extraJvmArgs).toBe('-XX:+UseG1GC');
    expect(mergedSettings.enableMultiplayer).toBe(false);

    // 6. Smart Drop: 1.17+ resource pack with vanilla core shaders stays 'resourcepack'; fake .jar is 'unknown'
    const coreShaderRp = path.join(tmp, 'VanillaCoreShaderRP.zip');
    await writeZipArchive(coreShaderRp, [
      { name: 'pack.mcmeta', data: Buffer.from('{"pack":{"pack_format":34,"description":"RP"}}') },
      { name: 'assets/minecraft/shaders/core/rendertype_text.fsh', data: Buffer.from('void main(){}') }
    ]);
    const fakeJar = path.join(tmp, 'corrupt.jar');
    await fs.writeFile(fakeJar, 'not-a-zip');
    const dropCheck = await classifyDropFiles([coreShaderRp, fakeJar]);
    expect(dropCheck.map((d) => d.kind)).toEqual(['resourcepack', 'unknown']);

    // 7. Voice hotkey validator, archive ADS/device-name defense, redaction & index.html CSP alignment
    expect(isSafeVoiceHotkeyAccelerator('CommandOrControl+Shift+M')).toBe(true);
    expect(isSafeVoiceHotkeyAccelerator('F9')).toBe(true);
    expect(isSafeVoiceHotkeyAccelerator('A')).toBe(false);
    expect(isSafeVoiceHotkeyAccelerator('CommandOrControl+C')).toBe(false);
    expect(isSafeVoiceHotkeyAccelerator('Enter')).toBe(false);

    expect(() => assertSafeArchiveEntryName('level.dat:hidden')).toThrow('Unsafe archive path');
    expect(() => assertSafeArchiveEntryName('folder/CON.txt')).toThrow('Unsafe archive path');

    const redacted = redactSensitiveText('--accessToken eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345 "voiceTurnCredential": "myPass"');
    expect(redacted).not.toContain('eyJhbGci');
    expect(redacted).not.toContain('myPass');

    const indexHtml = await fs.readFile(path.resolve('apps/desktop/renderer/index.html'), 'utf8');
    expect(indexHtml).toContain('wss:');
    expect(indexHtml).toContain('mediastream:');

    // 8. MQTT CONNACK/SUBACK rejection return codes decoded accurately
    const rejectPkts = decodeMqttPackets(new Uint8Array([0x20, 0x02, 0x00, 0x05, 0x90, 0x03, 0x00, 0x01, 0x80]));
    expect(rejectPkts.packets).toEqual([
      { type: MQTT_PACKET.CONNACK, returnCode: 5 },
      { type: MQTT_PACKET.SUBACK, returnCode: 0x80 }
    ]);

    // 9. In-app update installer URL validation, streaming download, MZ verification & path confinement
    expect(isTrustedInstallerDownloadUrl('https://github.com/demo/craftdeck/releases/download/v0.2.0/CraftDeck.exe', 'demo/craftdeck')).toBe(true);
    expect(isTrustedInstallerDownloadUrl('https://evil.example.com/CraftDeck.exe', 'demo/craftdeck')).toBe(false);
    expect(isTrustedInstallerDownloadUrl('https://github.com/demo/craftdeck/releases/download/v0.2.0/notes.txt', 'demo/craftdeck')).toBe(false);

    const updatesDir = path.join(tmp, 'updates');
    const fakeExe = Buffer.alloc(2048);
    fakeExe[0] = 0x4d; // 'M'
    fakeExe[1] = 0x5a; // 'Z'
    let sawProgress = false;
    const dl = await downloadLauncherUpdateInstaller({
      downloadUrl: 'https://github.com/demo/craftdeck/releases/download/v0.2.0/CraftDeck-Setup-0.2.0.exe',
      version: '0.2.0',
      updatesDir,
      repoSlug: 'demo/craftdeck',
      onProgress: (p) => { if (p.percent === 100) sawProgress = true; },
      fetcher: vi.fn(async () => new Response(fakeExe, { status: 200, headers: { 'content-length': String(fakeExe.length) } })) as unknown as typeof fetch
    });
    expect(sawProgress).toBe(true);
    expect(await verifyDownloadedUpdateInstaller(dl.filePath, updatesDir)).toBeTruthy();

    // Non-PE response must be rejected and cleaned up
    await expect(downloadLauncherUpdateInstaller({
      downloadUrl: 'https://github.com/demo/craftdeck/releases/download/v0.2.1/CraftDeck-Setup-0.2.1.exe',
      version: '0.2.1',
      updatesDir,
      repoSlug: 'demo/craftdeck',
      fetcher: vi.fn(async () => new Response('<html>404</html>'.repeat(100), { status: 200 })) as unknown as typeof fetch
    })).rejects.toThrow('MZ');

    // 10. Path security: allows canonical & win32 8.3 short paths while strictly blocking junctions/symlinks
    const regularDir = path.join(tmp, 'regular-dir');
    await fs.mkdir(regularDir, { recursive: true });
    const regularReal = await fs.realpath(regularDir);
    expect(await isNonSymlinkRealpathEquivalent(regularDir, regularReal)).toBe(true);
    expect(await assertRegularDirectory(regularDir)).toBe(regularReal);

    const junctionLink = path.join(tmp, 'dir~1-link');
    await fs.symlink(regularReal, junctionLink, process.platform === 'win32' ? 'junction' : 'dir');
    expect(await isNonSymlinkRealpathEquivalent(junctionLink, regularReal)).toBe(false);
    await expect(assertRegularDirectory(junctionLink)).rejects.toThrow('常规目录');

    // 11. Modpack download resilience: automatic retry + HTTP Range resume + concurrency-safe staging
    const modsDir = path.join(tmp, 'mods-parallel');
    await fs.mkdir(modsDir, { recursive: true });
    const fullPayload = Buffer.from('PK\x03\x04' + 'craftdeck-mod-payload-'.repeat(64));
    const fullSha1 = createHash('sha1').update(fullPayload).digest('hex');
    let resumeCalls = 0;
    let sawRangeHeader = false;
    const flakyFetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      // Mirror returns 404 -> immediate fallback to official CDN
      if (url.includes('mod.mcimirror.top')) {
        return new Response('Not Found', { status: 404 });
      }
      resumeCalls += 1;
      const range = (init?.headers as Record<string, string> | undefined)?.Range;
      if (resumeCalls === 1) {
        // First attempt flushes 100 bytes to disk, then drops the socket mid-stream
        const half = fullPayload.subarray(0, 100);
        let sent = false;
        return new Response(new ReadableStream({
          async pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(half);
              return;
            }
            await new Promise((r) => setTimeout(r, 25));
            controller.error(new Error('socket hang up'));
          }
        }), { status: 200, headers: { 'content-length': String(fullPayload.length) } });
      }
      if (range === 'bytes=100-') {
        sawRangeHeader = true;
        const rest = fullPayload.subarray(100);
        return new Response(rest, {
          status: 206,
          headers: {
            'content-length': String(rest.length),
            'content-range': `bytes 100-${fullPayload.length - 1}/${fullPayload.length}`
          }
        });
      }
      return new Response(fullPayload, { status: 200, headers: { 'content-length': String(fullPayload.length) } });
    }) as unknown as typeof fetch;

    const resumeTarget = path.join(modsDir, 'resumed-mod.jar');
    await downloadContentFile({
      file: {
        name: 'resumed-mod.jar',
        url: 'https://cdn.modrinth.com/data/test/versions/1/resumed-mod.jar',
        size: fullPayload.length,
        hashes: { sha1: fullSha1 },
        primary: true
      },
      target: resumeTarget,
      fetcher: flakyFetcher,
      signal: new AbortController().signal
    });
    expect(sawRangeHeader).toBe(true);
    expect(Buffer.compare(await fs.readFile(resumeTarget), fullPayload)).toBe(0);

    // 4 concurrent downloads into the exact same directory must not clobber each other's staging dirs
    const parallelFetcher = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 15));
      return new Response(fullPayload, { status: 200, headers: { 'content-length': String(fullPayload.length) } });
    }) as unknown as typeof fetch;
    await Promise.all([0, 1, 2, 3].map((i) => downloadContentFile({
      file: {
        name: `mod-${i}.jar`,
        url: `https://github.com/demo/mods/releases/download/v1/mod-${i}.jar`,
        size: fullPayload.length,
        hashes: { sha1: fullSha1 },
        primary: true
      },
      target: path.join(modsDir, `mod-${i}.jar`),
      fetcher: parallelFetcher,
      signal: new AbortController().signal
    })));
    for (const i of [0, 1, 2, 3]) {
      expect(Buffer.compare(await fs.readFile(path.join(modsDir, `mod-${i}.jar`)), fullPayload)).toBe(0);
    }

    // fetchContentJson retries transient 502 and succeeds
    let apiCalls = 0;
    const flakyApi = vi.fn(async () => {
      apiCalls += 1;
      if (apiCalls === 1) return new Response('Bad Gateway', { status: 502 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;
    expect(await fetchContentJson(flakyApi, 'https://api.modrinth.com/v2/tag/loader')).toEqual({ ok: true });
    expect(apiCalls).toBe(2);

    // 12. Multi-segment parallel HTTP Range download (>= 1.5 MiB) + instant verified SHA-1 local cache hit
    const bigBuf = Buffer.alloc(2 * 1024 * 1024);
    for (let i = 0; i < bigBuf.length; i += 1) bigBuf[i] = (i * 31 + 7) & 0xff;
    const bigSha1 = createHash('sha1').update(bigBuf).digest('hex');
    const seenRanges: string[] = [];
    let droppedSeg2Once = false;
    const rangeFetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string> | undefined)?.Range ?? '';
      seenRanges.push(range);
      const m = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (!m) return new Response(bigBuf, { status: 200, headers: { 'content-length': String(bigBuf.length) } });
      const start = Number(m[1]);
      const end = Number(m[2]);
      if (start > 0 && !droppedSeg2Once) {
        droppedSeg2Once = true;
        throw new Error('simulated transient segment reset');
      }
      const slice = bigBuf.subarray(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: {
          'content-length': String(slice.length),
          'content-range': `bytes ${start}-${end}/${bigBuf.length}`
        }
      });
    }) as unknown as typeof fetch;

    const cacheDir = path.join(tmp, 'content-cache');
    const bigTarget1 = path.join(modsDir, 'big-mod-1.jar');
    await downloadContentFile({
      file: {
        name: 'big-mod-1.jar',
        url: 'https://github.com/demo/mods/releases/download/v1/big-mod-1.jar',
        size: bigBuf.length,
        hashes: { sha1: bigSha1 },
        primary: true
      },
      target: bigTarget1,
      cacheDir,
      fetcher: rangeFetcher,
      signal: new AbortController().signal
    });
    expect(seenRanges.length).toBeGreaterThanOrEqual(5); // 4 segments + 1 segment retry
    expect(Buffer.compare(await fs.readFile(bigTarget1), bigBuf)).toBe(0);

    // Second download with same SHA-1 hits local verified cache with ZERO network requests!
    const zeroNetFetcher = vi.fn(async () => { throw new Error('Should not hit network on cache hit'); }) as unknown as typeof fetch;
    const bigTarget2 = path.join(modsDir, 'big-mod-2.jar');
    await downloadContentFile({
      file: {
        name: 'big-mod-2.jar',
        url: 'https://github.com/demo/mods/releases/download/v1/big-mod-2.jar',
        size: bigBuf.length,
        hashes: { sha1: bigSha1 },
        primary: true
      },
      target: bigTarget2,
      cacheDir,
      fetcher: zeroNetFetcher,
      signal: new AbortController().signal
    });
    expect(zeroNetFetcher).not.toHaveBeenCalled();
    expect(Buffer.compare(await fs.readFile(bigTarget2), bigBuf)).toBe(0);
  });

  it('persists chunked download checkpoints across cancel/retry and validates custom proxy & HTTPS mirror settings', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'craftdeck-chunk-resume-'));
    const modsDir = path.join(tmp, 'mods');
    const cacheDir = path.join(tmp, 'content-cache');
    await fs.mkdir(modsDir, { recursive: true });

    // 1. Persistent chunk checkpoint resume: Run 1 completes chunks 0..1 then aborts;
    //    Run 2 skips already-completed chunks and completes with exact SHA-1 match.
    const payload = Buffer.alloc(3 * 1024 * 1024); // 3 MiB (>= 1.5 MiB threshold -> 4 x 768 KiB chunks)
    for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 17 + 13) & 0xff;
    const sha1 = createHash('sha1').update(payload).digest('hex');

    const run1Ranges: string[] = [];
    const run1Abort = new AbortController();
    let run1DeliveredChunks = 0;
    const abortingFetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string> | undefined)?.Range ?? '';
      run1Ranges.push(range);
      const m = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (!m) throw new Error('Expected Range header');
      const start = Number(m[1]);
      const end = Number(m[2]);
      if (start === 0) {
        run1DeliveredChunks += 1;
        const slice = payload.subarray(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: { 'content-length': String(slice.length), 'content-range': `bytes ${start}-${end}/${payload.length}` }
        });
      }
      // Pause sibling chunks slightly so chunk 0 commits to `.chunks.json`, then abort run 1
      await new Promise((r) => setTimeout(r, 60));
      run1Abort.abort(new DOMException('User canceled', 'AbortError'));
      throw new DOMException('User canceled', 'AbortError');
    }) as unknown as typeof fetch;

    const targetPath = path.join(modsDir, 'resumed-pack.mrpack');
    await expect(downloadContentFile({
      file: {
        name: 'resumed-pack.mrpack',
        url: 'https://github.com/demo/packs/releases/download/v1/resumed-pack.mrpack',
        size: payload.length,
        hashes: { sha1 },
        primary: true
      },
      target: targetPath,
      cacheDir,
      fetcher: abortingFetcher,
      signal: run1Abort.signal
    })).rejects.toThrow();

    expect(run1DeliveredChunks).toBe(1);
    const checkpointFile = path.join(cacheDir, 'partial', sha1, 'download.part.chunks.json');
    const savedCheckpoint = JSON.parse(await fs.readFile(checkpointFile, 'utf8')) as { totalSize: number; done: number[] };
    expect(savedCheckpoint.totalSize).toBe(payload.length);
    expect(savedCheckpoint.done).toContain(0);

    // Run 2: resumes using `.chunks.json` and MUST NOT re-request chunk 0 (bytes=0-...)!
    const run2Ranges: string[] = [];
    const resumingFetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string> | undefined)?.Range ?? '';
      run2Ranges.push(range);
      const m = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (!m) throw new Error('Expected Range header');
      const start = Number(m[1]);
      const end = Number(m[2]);
      const slice = payload.subarray(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: { 'content-length': String(slice.length), 'content-range': `bytes ${start}-${end}/${payload.length}` }
      });
    }) as unknown as typeof fetch;

    await downloadContentFile({
      file: {
        name: 'resumed-pack.mrpack',
        url: 'https://github.com/demo/packs/releases/download/v1/resumed-pack.mrpack',
        size: payload.length,
        hashes: { sha1 },
        primary: true
      },
      target: targetPath,
      cacheDir,
      fetcher: resumingFetcher,
      signal: new AbortController().signal
    });
    expect(run2Ranges.some((r) => r.startsWith('bytes=0-'))).toBe(false);
    expect(run2Ranges.length).toBeGreaterThanOrEqual(3);
    expect(Buffer.compare(await fs.readFile(targetPath), payload)).toBe(0);
    // Partial staging dir cleaned up after promotion
    await expect(fs.lstat(checkpointFile)).rejects.toThrow();

    // 2. Custom HTTPS content mirror routing & fallback
    expect(resolveCustomContentMirrorUrl(
      'https://mirror.example.com/mc',
      'https://cdn.modrinth.com/data/abc/versions/v1/mod.jar'
    )).toEqual({
      url: 'https://mirror.example.com/mc/data/abc/versions/v1/mod.jar',
      origin: 'https://mirror.example.com'
    });
    expect(resolveCustomContentMirrorUrl(
      'https://mirror.example.com/',
      'https://mediafilez.forgecdn.net/files/1234/567/mod.jar'
    )).toEqual({
      url: 'https://mirror.example.com/files/1234/567/mod.jar',
      origin: 'https://mirror.example.com'
    });
    // Non-HTTPS or credentialed custom mirrors are rejected
    expect(resolveCustomContentMirrorUrl('http://mirror.example.com', 'https://cdn.modrinth.com/data/a/b.jar')).toBeUndefined();
    expect(resolveCustomContentMirrorUrl('https://u:p@mirror.example.com', 'https://cdn.modrinth.com/data/a/b.jar')).toBeUndefined();

    const smallPayload = Buffer.from('custom-mirror-mod-payload');
    const smallSha1 = createHash('sha1').update(smallPayload).digest('hex');
    const mirrorHits: string[] = [];
    const customMirrorFetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      mirrorHits.push(url);
      if (url.startsWith('https://mirror.example.com/')) {
        return new Response(smallPayload, { status: 200, headers: { 'content-length': String(smallPayload.length) } });
      }
      throw new Error(`Unexpected fallback url: ${url}`);
    }) as unknown as typeof fetch;

    const mirrorTarget = path.join(modsDir, 'from-mirror.jar');
    await downloadContentFile({
      file: {
        name: 'from-mirror.jar',
        url: 'https://cdn.modrinth.com/data/proj1/versions/ver1/from-mirror.jar',
        size: smallPayload.length,
        hashes: { sha1: smallSha1 },
        primary: true
      },
      target: mirrorTarget,
      customMirrorUrl: 'https://mirror.example.com',
      fetcher: customMirrorFetcher,
      signal: new AbortController().signal
    });
    expect(mirrorHits[0]).toBe('https://mirror.example.com/data/proj1/versions/ver1/from-mirror.jar');
    expect(Buffer.compare(await fs.readFile(mirrorTarget), smallPayload)).toBe(0);

    // 3. Schema validation for httpProxyUrl and contentMirrorUrl
    expect(launcherSettingsSchema.parse({ httpProxyUrl: 'http://127.0.0.1:7890' }).httpProxyUrl).toBe('http://127.0.0.1:7890');
    expect(launcherSettingsSchema.parse({ httpProxyUrl: 'socks5://127.0.0.1:1080' }).httpProxyUrl).toBe('socks5://127.0.0.1:1080');
    expect(launcherSettingsSchema.parse({ contentMirrorUrl: 'https://mirror.example.com' }).contentMirrorUrl).toBe('https://mirror.example.com');
    expect(() => launcherSettingsSchema.parse({ httpProxyUrl: 'ftp://127.0.0.1:21' })).toThrow();
    expect(() => launcherSettingsSchema.parse({ httpProxyUrl: 'http://user:pass@127.0.0.1:7890' })).toThrow();
    expect(() => launcherSettingsSchema.parse({ contentMirrorUrl: 'http://mirror.example.com' })).toThrow();
    expect(() => launcherSettingsSchema.parse({ contentMirrorUrl: 'https://mirror.example.com?token=1' })).toThrow();
  });
});
