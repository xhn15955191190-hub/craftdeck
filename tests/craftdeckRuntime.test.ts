import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { JavaRuntimeInfo } from '../src/launcher/javaRuntimeManager.js';
import {
  buildLaunchCommand,
  buildServerConnectArgs,
  supportsQuickPlayMultiplayer
} from '../src/launcher/launchCommandBuilder.js';
import { launcherSettingsSchema } from '../src/launcher/launcherSchemas.js';
import { scanInstalledMinecraftVersions } from '../src/launcher/minecraftScanner.js';
import { runPreLaunchHealthCheck } from '../src/launcher/preLaunchHealthCheck.js';
import { createRepairPlan } from '../src/launcher/repairPlanner.js';
import {
  analyzeJvmArgs,
  getJavaRecommendation,
  pickBestJavaRuntime,
  suggestMemorySettings
} from '../src/launcher/runtimeAdvisor.js';
import { parseInstalledVersion } from '../src/launcher/versionParser.js';
import { listLoaderVersions } from '../src/launcher/installation/xmclInstallationEngine.js';

function makeRuntime(major: number, version: string, executable = 'javaw.exe'): JavaRuntimeInfo {
  return {
    path: `C:\\Java\\jdk-${major}\\bin\\${executable}`,
    source: 'common',
    executable,
    exists: true,
    version: { raw: version, major, version }
  };
}

async function createSyntheticMinecraft(options: { withJar?: boolean; withAssetIndex?: boolean; versionId?: string; mcVersion?: string } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'craftdeck-mc-'));
  const versionId = options.versionId ?? '1.20.1';
  const mcVersion = options.mcVersion ?? '1.20.1';
  const versionDir = path.join(root, 'versions', versionId);
  await fs.mkdir(versionDir, { recursive: true });
  await fs.mkdir(path.join(root, 'libraries', 'com', 'example', 'demo', '1.0'), { recursive: true });
  await fs.mkdir(path.join(root, 'assets', 'indexes'), { recursive: true });
  await fs.mkdir(path.join(root, 'assets', 'objects'), { recursive: true });

  await fs.writeFile(
    path.join(root, 'libraries', 'com', 'example', 'demo', '1.0', 'demo-1.0.jar'),
    'fake-lib'
  );
  if (options.withJar !== false) {
    await fs.writeFile(path.join(versionDir, `${versionId}.jar`), 'fake-client-jar');
  }
  if (options.withAssetIndex !== false) {
    await fs.writeFile(
      path.join(root, 'assets', 'indexes', '5.json'),
      JSON.stringify({ objects: {} })
    );
  }
  await fs.writeFile(
    path.join(versionDir, `${versionId}.json`),
    JSON.stringify({
      id: versionId,
      type: 'release',
      mainClass: 'net.minecraft.client.main.Main',
      assets: '5',
      assetIndex: { id: '5', url: 'https://piston-meta.mojang.com/v1/packages/00/5.json', sha1: '0'.repeat(40), size: 14 },
      downloads: {
        client: { url: 'https://piston-data.mojang.com/v1/objects/00/client.jar', sha1: '1'.repeat(40), size: 15 }
      },
      libraries: [
        {
          name: 'com.example:demo:1.0',
          downloads: {
            artifact: {
              path: 'com/example/demo/1.0/demo-1.0.jar',
              url: 'https://libraries.minecraft.net/com/example/demo/1.0/demo-1.0.jar',
              sha1: '2'.repeat(40),
              size: 8
            }
          }
        }
      ],
      arguments: {
        jvm: ['-Djava.library.path=${natives_directory}', '-cp', '${classpath}'],
        game: ['--username', '${auth_player_name}', '--version', '${version_name}', '--gameDir', '${game_directory}', '--assetsDir', '${assets_root}', '--assetIndex', '${assets_index_name}', '--uuid', '${auth_uuid}', '--accessToken', '${auth_access_token}']
      }
    }),
    'utf8'
  );
  return { root, versionId, mcVersion };
}

describe('CraftDeck runtime advisor, health check, launch builder & repair planner', () => {
  it('recommends accurate Java versions including legacy 1.12.2 upper-bound mismatch', () => {
    const legacyOk = getJavaRecommendation('1.12.2', { raw: '1.8.0_421', major: 8, version: '1.8.0_421' });
    expect(legacyOk.compatible).toBe(true);
    expect(legacyOk.recommendedMajor).toBe(8);

    const legacyTooNew = getJavaRecommendation('1.12.2', { raw: '21.0.5', major: 21, version: '21.0.5' });
    expect(legacyTooNew.compatible).toBe(false);
    expect(legacyTooNew.reason).toContain('过高');

    const modernTooOld = getJavaRecommendation('1.21.4', { raw: '17.0.13', major: 17, version: '17.0.13' });
    expect(modernTooOld.compatible).toBe(false);
    expect(modernTooOld.minimumMajor).toBe(21);
    expect(modernTooOld.reason).toContain('过低');

    const modernOk = getJavaRecommendation('1.21.4', { raw: '21.0.5', major: 21, version: '21.0.5' });
    expect(modernOk.compatible).toBe(true);
  });

  it('picks the best Java runtime per Minecraft version and prefers javaw.exe', () => {
    const runtimes: JavaRuntimeInfo[] = [
      makeRuntime(21, '21.0.5', 'java.exe'),
      makeRuntime(21, '21.0.5', 'javaw.exe'),
      makeRuntime(17, '17.0.13', 'javaw.exe'),
      makeRuntime(8, '1.8.0_421', 'javaw.exe')
    ];
    expect(pickBestJavaRuntime('1.21.4', runtimes)?.path).toContain('jdk-21\\bin\\javaw.exe');
    expect(pickBestJavaRuntime('1.20.1', runtimes)?.version?.major).toBe(17);
    expect(pickBestJavaRuntime('1.12.2', runtimes)?.version?.major).toBe(8);
    expect(pickBestJavaRuntime('1.21.4', [])).toBeUndefined();
  });

  it('detects JVM arg hazards and suggests sensible memory bounds', () => {
    const bad = analyzeJvmArgs({
      minMemoryMb: 4096,
      maxMemoryMb: 2048,
      extraJvmArgs: '-Xmx8G -cp foo.jar "unclosed',
      systemMemoryMb: 16384
    });
    expect(bad.hasDuplicateXmx).toBe(true);
    expect(bad.hasManagedClasspathArgs).toBe(true);
    expect(bad.issues.length).toBeGreaterThanOrEqual(3);

    const modpackMem = suggestMemorySettings({ isModpack: true, modCount: 180, systemMemoryMb: 16384 });
    expect(modpackMem.profile).toBe('large_modpack');
    expect(modpackMem.recommendedMaxMb).toBeLessThanOrEqual(modpackMem.maxAllowedMb);
  });

  it('runs pre-launch health check across healthy, missing-java, too-old, too-new, and missing-files cases', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'craftdeck-health-'));
    const fakeJava = path.join(tempDir, 'javaw.exe');
    await fs.writeFile(fakeJava, 'stub');
    const { root, versionId } = await createSyntheticMinecraft();
    const scanned = await scanInstalledMinecraftVersions({ minecraftRoot: root });
    expect(scanned).toHaveLength(1);
    expect(scanned[0]!.isLaunchable).toBe(true);

    const baseSettings = launcherSettingsSchema.parse({ minecraftRoot: root, javaPath: fakeJava, selectedVersionId: versionId });

    const okRes = await runPreLaunchHealthCheck({
      settings: baseSettings,
      dataDir: path.join(tempDir, 'data'),
      logsDir: path.join(tempDir, 'logs'),
      selectedVersion: scanned[0],
      javaVersion: { raw: '17.0.13', major: 17, version: '17.0.13' },
      systemMemoryMb: 16384
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.items.every((i) => i.severity === 'ok')).toBe(true);

    // Java too old for 1.20.1 (Java 8 < 17) -> error
    const oldJavaRes = await runPreLaunchHealthCheck({
      settings: baseSettings,
      dataDir: path.join(tempDir, 'data'),
      logsDir: path.join(tempDir, 'logs'),
      selectedVersion: scanned[0],
      javaVersion: { raw: '1.8.0_421', major: 8, version: '1.8.0_421' },
      systemMemoryMb: 16384
    });
    expect(oldJavaRes.ok).toBe(false);
    expect(oldJavaRes.items.find((i) => i.id === 'java_version')?.severity).toBe('error');

    // Legacy 1.12.2 with Java 21 -> warning
    const legacyRes = await runPreLaunchHealthCheck({
      settings: baseSettings,
      dataDir: path.join(tempDir, 'data'),
      logsDir: path.join(tempDir, 'logs'),
      selectedVersion: { ...scanned[0]!, minecraftVersion: '1.12.2' },
      javaVersion: { raw: '21.0.5', major: 21, version: '21.0.5' },
      systemMemoryMb: 16384
    });
    expect(legacyRes.items.find((i) => i.id === 'java_version')?.severity).toBe('warning');
  });

  it('builds launch commands with direct-connect args (quickPlay vs legacy --server) and authlib-injector', async () => {
    const { root, versionId } = await createSyntheticMinecraft();
    const fakeJava = path.join(root, 'javaw.exe');
    const fakeAuthlib = path.join(root, 'authlib-injector.jar');
    await fs.writeFile(fakeJava, 'stub');
    await fs.writeFile(fakeAuthlib, 'stub-jar');
    const parsed = await parseInstalledVersion(root, versionId);
    const settings = launcherSettingsSchema.parse({
      minecraftRoot: root,
      javaPath: fakeJava,
      selectedVersionId: versionId,
      minMemoryMb: 512,
      maxMemoryMb: 4096,
      playerName: 'Steve'
    });

    expect(supportsQuickPlayMultiplayer('1.20.1')).toBe(true);
    expect(supportsQuickPlayMultiplayer('1.19.4')).toBe(false);
    expect(buildServerConnectArgs('1.20.1', { host: '127.0.0.1', port: 25565 })).toEqual([
      '--quickPlayMultiplayer',
      '127.0.0.1:25565'
    ]);
    expect(buildServerConnectArgs('1.19.2', { host: '127.0.0.1', port: 25565 })).toEqual([
      '--server',
      '127.0.0.1',
      '--port',
      '25565'
    ]);

    const cmd = buildLaunchCommand({
      minecraftRoot: root,
      version: parsed,
      settings,
      nativesDirectory: path.join(root, 'natives'),
      serverAddress: { host: '127.0.0.1', port: 25565 },
      identity: {
        kind: 'authlib',
        playerName: 'Steve',
        uuid: '00000000000040008000000000000001',
        accessToken: 'secret-token',
        authServer: 'https://littleskin.cn/api/yggdrasil',
        authlibInjectorPath: fakeAuthlib
      }
    });
    expect(cmd.args).toContain('-Xmx4096M');
    expect(cmd.args).toContain('-Xms512M');
    expect(cmd.args).toContain(`-javaagent:${fakeAuthlib}=https://littleskin.cn/api/yggdrasil`);
    expect(cmd.args).toContain('--quickPlayMultiplayer');
    expect(cmd.args).toContain('127.0.0.1:25565');
    expect(cmd.args).toContain(parsed.mainClass);
  });

  it('plans repairs for missing client jar and asset index', async () => {
    const { root, versionId } = await createSyntheticMinecraft({ withJar: false, withAssetIndex: false });
    const plan = await createRepairPlan({ minecraftRoot: root, versionId });
    expect(plan.missingVersionJar).toHaveLength(1);
    expect(plan.missingAssetsIndex).toHaveLength(1);
    expect(plan.summary.autoRepairCount).toBe(2);
  });

  it('ignores hidden .install dirs and hides unmanaged vanilla parents of managed modded instances', async () => {
    const { root } = await createSyntheticMinecraft({ versionId: '26.3', mcVersion: '26.3' });
    // Hidden staging folder created by installer tools must never appear as an instance
    await fs.mkdir(path.join(root, 'versions', '.install'), { recursive: true });
    // Managed modded instance inheriting from 26.3
    const fabricDir = path.join(root, 'versions', '26.3-fabric');
    await fs.mkdir(fabricDir, { recursive: true });
    await fs.writeFile(
      path.join(fabricDir, '26.3-fabric.json'),
      JSON.stringify({
        id: '26.3-fabric',
        inheritsFrom: '26.3',
        type: 'release',
        mainClass: 'net.fabricmc.loader.impl.launch.knot.KnotClient',
        libraries: []
      }),
      'utf8'
    );
    await fs.writeFile(path.join(fabricDir, '.companion-installation.json'), JSON.stringify({ status: 'ready' }), 'utf8');

    const scanned = await scanInstalledMinecraftVersions({ minecraftRoot: root });
    expect(scanned.map((v) => v.versionId)).toEqual(['26.3-fabric']);

    // If 26.3 itself is explicitly installed as a managed standalone instance, both show up
    await fs.writeFile(path.join(root, 'versions', '26.3', '.companion-installation.json'), JSON.stringify({ status: 'ready' }), 'utf8');
    const scannedBoth = await scanInstalledMinecraftVersions({ minecraftRoot: root });
    expect(scannedBoth.map((v) => v.versionId)).toEqual(['26.3', '26.3-fabric']);
  });

  it('supports Forge across non-1.20.1 versions, year-based NeoForge (26.x), and JSON javaVersion.majorVersion', async () => {
    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('minecraftforge.net')) {
        return new Response(
          '<metadata><versioning><versions><version>1.21.4-54.1.0</version><version>1.21.4-54.0.26</version><version>1.19.2-43.4.0</version></versions></versioning></metadata>',
          { status: 200 }
        );
      }
      if (url.includes('maven.neoforged.net')) {
        return new Response(
          JSON.stringify({ versions: ['21.1.115', '26.3.0.4-beta', '26.3.0.12'] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    };

    const forge1214 = await listLoaderVersions('1.21.4', 'forge', fakeFetch);
    expect(forge1214.versions.map((v) => v.version)).toEqual(['54.1.0', '54.0.26']);
    const forge1192 = await listLoaderVersions('1.19.2', 'forge', fakeFetch);
    expect(forge1192.versions.map((v) => v.version)).toEqual(['43.4.0']);

    const neo26 = await listLoaderVersions('26.3', 'neoforge', fakeFetch);
    expect(neo26.versions.map((v) => v.version)).toEqual(['26.3.0.12', '26.3.0.4-beta']);

    // JSON javaVersion.majorVersion takes precedence (e.g., Java 25 for future MC 26.3)
    const rec25 = getJavaRecommendation('26.3', { raw: '21.0.5', major: 21, version: '21.0.5' }, 25);
    expect(rec25.minimumMajor).toBe(25);
    expect(rec25.compatible).toBe(false);
    expect(rec25.reason).toContain('Java 25');

    // afterLaunchAction safe coercion
    expect(launcherSettingsSchema.parse({}).afterLaunchAction).toBe('keep');
    expect(launcherSettingsSchema.parse({ afterLaunchAction: 'tray' }).afterLaunchAction).toBe('tray');
    expect(launcherSettingsSchema.parse({ afterLaunchAction: 'bogus' }).afterLaunchAction).toBe('keep');
  });

  it('appends --width/--height for legacy minecraftArguments and flags unclosed JVM quotes as error', async () => {
    const { root, versionId } = await createSyntheticMinecraft({ versionId: '1.12.2', mcVersion: '1.12.2' });
    const fakeJava = path.join(root, 'javaw.exe');
    await fs.writeFile(fakeJava, 'stub');
    // Rewrite version JSON as legacy pre-1.13 minecraftArguments format
    await fs.writeFile(
      path.join(root, 'versions', versionId, `${versionId}.json`),
      JSON.stringify({
        id: versionId,
        type: 'release',
        mainClass: 'net.minecraft.client.main.Main',
        minecraftArguments: '--username ${auth_player_name} --version ${version_name} --gameDir ${game_directory}',
        assets: '1.12',
        assetIndex: { id: '1.12' },
        libraries: []
      })
    );
    await fs.writeFile(path.join(root, 'assets', 'indexes', '1.12.json'), '{}');

    const parsed = await parseInstalledVersion(root, versionId);
    const settings = launcherSettingsSchema.parse({
      minecraftRoot: root,
      javaPath: fakeJava,
      selectedVersionId: versionId,
      gameWindowWidth: 1600,
      gameWindowHeight: 900,
      extraJvmArgs: '-Dfoo="unclosed'
    });

    const cmd = buildLaunchCommand({
      minecraftRoot: root,
      version: parsed,
      settings: { ...settings, extraJvmArgs: '' },
      nativesDirectory: path.join(root, 'natives')
    });
    const wIdx = cmd.args.indexOf('--width');
    const hIdx = cmd.args.indexOf('--height');
    expect(wIdx).toBeGreaterThan(-1);
    expect(cmd.args[wIdx + 1]).toBe('1600');
    expect(hIdx).toBeGreaterThan(-1);
    expect(cmd.args[hIdx + 1]).toBe('900');

    const health = await runPreLaunchHealthCheck({
      settings,
      dataDir: root,
      logsDir: root,
      selectedVersion: (await scanInstalledMinecraftVersions({ minecraftRoot: root }))[0],
      javaVersion: { raw: '1.8.0_421', major: 8, version: '1.8.0_421' },
      systemMemoryMb: 16384
    });
    expect(health.items.find((i) => i.id === 'jvm_args')?.severity).toBe('error');
  });
});
