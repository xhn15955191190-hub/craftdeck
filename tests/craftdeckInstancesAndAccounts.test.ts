import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AsyncSafeStorageAdapter } from '../src/desktop/openAiSecureCredentialStore.js';
import { LauncherAccountService } from '../src/launcher/accounts/launcherAccountService.js';
import { LauncherIntegrations } from '../src/launcher/launcherIntegrations.js';
import { readInstanceMetadataStore, updateInstanceMetadata } from '../src/launcher/instanceMetadata.js';
import { mergeInstanceLaunchSettings } from '../src/launcher/instanceManager.js';
import { launcherSettingsSchema } from '../src/launcher/launcherSchemas.js';
import {
  listInstanceMods,
  listTrashedInstanceMods,
  restoreInstanceMod,
  setModEnabled,
  trashInstanceMod
} from '../src/launcher/modManager.js';
import { createSaveBackup, listSaves } from '../src/launcher/saveManager.js';
import { parseInviteCode, SCAFFOLDING_SPEC_EXAMPLE } from '../src/multiplayer/inviteCode.js';
import { assertUsableLanPort, parseLanPortFromLogLine } from '../src/multiplayer/lanPortDetector.js';
import { ContentProviderClient } from '../src/launcher/content/contentProviders.js';
import { loadBundledMcmodFixtures } from '../src/launcher/content/mcmodCatalogLoader.js';
import { lookupMcmodProject, resolveMcmodSearchQueries } from '../src/launcher/content/mcmodCatalog.js';
import { formatErrorMessage } from '../apps/desktop/renderer/src/errors.js';

function createFakeSafeStorage(available = true): AsyncSafeStorageAdapter {
  const prefix = Buffer.from('ENC:');
  return {
    isAsyncEncryptionAvailable: async () => available,
    encryptStringAsync: async (plainText) => Buffer.concat([prefix, Buffer.from(plainText, 'utf8')]),
    decryptStringAsync: async (encrypted) => ({
      result: encrypted.subarray(prefix.length).toString('utf8'),
      shouldReEncrypt: false
    }),
    getSelectedStorageBackend: () => 'dpapi'
  };
}

describe('CraftDeck accounts, integrations, instances, multiplayer & error UX', () => {
  it('validates Microsoft Client ID UUID and encrypts CurseForge API keys safely', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'craftdeck-int-'));
    const integrations = new LauncherIntegrations(dir, createFakeSafeStorage(true), 'win32');

    await expect(integrations.configure({ microsoftClientId: 'not-a-uuid' })).rejects.toThrow();

    const uuid = '11111111-2222-3333-4444-555555555555';
    const configured = await integrations.configure({ microsoftClientId: uuid, curseForgeApiKey: 'cf-secret-key' });
    expect(configured.microsoftClientId).toBe(uuid);
    expect(configured.curseForgeConfigured).toBe(true);
    expect(await integrations.readCurseForgeKey()).toBe('cf-secret-key');

    const cleared = await integrations.configure({ microsoftClientId: '', curseForgeApiKey: null });
    expect(cleared.microsoftClientId).toBe('');
    expect(cleared.curseForgeConfigured).toBe(false);
    expect(await integrations.readCurseForgeKey()).toBeUndefined();
  });

  it('manages offline accounts and requires configuration before Microsoft device-code login', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'craftdeck-acct-'));
    const service = new LauncherAccountService({
      storageDirectory: dir,
      safeStorage: createFakeSafeStorage(true),
      readMicrosoftClientId: () => ''
    });

    const cat1 = await service.addOffline({ name: 'Steve' });
    expect(cat1.accounts).toHaveLength(1);
    expect(cat1.accounts[0]!.profile.name).toBe('Steve');
    expect(cat1.activeAccountId).toBe(cat1.accounts[0]!.id);

    const cat2 = await service.addOffline({ name: 'Alex' });
    expect(cat2.accounts).toHaveLength(2);
    expect(cat2.activeAccountId).toBe(cat2.accounts[1]!.id);

    const activated = await service.setActive({ accountId: cat1.accounts[0]!.id });
    expect(activated.activeAccountId).toBe(cat1.accounts[0]!.id);

    const msStart = await service.beginMicrosoftLogin();
    expect(msStart).toEqual({ state: 'needs_configuration' });

    await expect(service.discoverYggdrasil('http://insecure.example.com/api')).rejects.toThrow('YGGDRASIL_HTTPS_REQUIRED');

    const afterForget = await service.forget({ accountId: cat1.accounts[0]!.id });
    expect(afterForget.accounts).toHaveLength(1);
  });

  it('persists instance metadata, merges per-instance overrides, and manages mods & saves', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'craftdeck-inst-'));
    const versionId = 'Fabric-1.20.1';
    const gameDir = path.join(root, 'versions', versionId);
    const modsDir = path.join(gameDir, 'mods');
    const savesDir = path.join(gameDir, 'saves', 'MyWorld');
    await fs.mkdir(modsDir, { recursive: true });
    await fs.mkdir(savesDir, { recursive: true });
    await fs.writeFile(path.join(modsDir, 'sodium.jar'), 'jar-content');
    await fs.writeFile(path.join(savesDir, 'level.dat'), 'world-bytes');

    // Metadata update + launch settings merge
    const metaPath = path.join(root, 'instances.json');
    await updateInstanceMetadata({
      metadataPath: metaPath,
      versionId,
      patch: { customMaxMemoryMb: 6144, customJavaPath: 'C:\\Java\\jdk-17\\bin\\javaw.exe' }
    });
    const store = await readInstanceMetadataStore(metaPath);
    const merged = mergeInstanceLaunchSettings(launcherSettingsSchema.parse({ maxMemoryMb: 4096 }), store.instances[versionId]);
    expect(merged.maxMemoryMb).toBe(6144);
    expect(merged.javaPath).toBe('C:\\Java\\jdk-17\\bin\\javaw.exe');

    // Mods list -> disable -> enable -> trash -> restore
    const mods1 = await listInstanceMods({ minecraftRoot: root, versionId, gameDirectory: gameDir });
    expect(mods1).toHaveLength(1);
    expect(mods1[0]!.enabled).toBe(true);

    await setModEnabled({ minecraftRoot: root, versionId, gameDirectory: gameDir, fileName: 'sodium.jar', enabled: false });
    const mods2 = await listInstanceMods({ minecraftRoot: root, versionId, gameDirectory: gameDir });
    expect(mods2[0]!.enabled).toBe(false);
    expect(mods2[0]!.fileName).toBe('sodium.jar.disabled');

    await trashInstanceMod({ minecraftRoot: root, versionId, gameDirectory: gameDir, fileName: 'sodium.jar.disabled' });
    expect(await listInstanceMods({ minecraftRoot: root, versionId, gameDirectory: gameDir })).toHaveLength(0);
    const trashed = await listTrashedInstanceMods({ minecraftRoot: root, versionId, gameDirectory: gameDir });
    expect(trashed).toHaveLength(1);

    await restoreInstanceMod({ minecraftRoot: root, versionId, gameDirectory: gameDir, trashFileName: trashed[0]!.trashFileName, fileName: trashed[0]!.originalFileName });
    expect(await listInstanceMods({ minecraftRoot: root, versionId, gameDirectory: gameDir })).toHaveLength(1);

    // Saves list + backup
    const saves = await listSaves({ minecraftRoot: root, versionId, gameDirectory: gameDir });
    expect(saves).toHaveLength(1);
    expect(saves[0]!.saveName).toBe('MyWorld');
    const backup = await createSaveBackup({
      minecraftRoot: root,
      versionId,
      gameDirectory: gameDir,
      saveName: 'MyWorld',
      backupDir: path.join(root, 'backups')
    });
    const stat = await fs.stat(backup.backupPath);
    expect(stat.size).toBeGreaterThan(20);
  });

  it('parses multiplayer invite codes from chat messages and detects LAN ports from logs', () => {
    const direct = parseInviteCode(SCAFFOLDING_SPEC_EXAMPLE);
    expect(direct.ok).toBe(true);

    const fromChat = parseInviteCode(`快来玩！邀请码是 ${SCAFFOLDING_SPEC_EXAMPLE}，我在生存服等你`);
    expect(fromChat.ok).toBe(true);
    if (fromChat.ok) {
      expect(fromChat.value.display).toBe(SCAFFOLDING_SPEC_EXAMPLE);
    }

    expect(parseInviteCode('not-a-code').ok).toBe(false);

    expect(parseLanPortFromLogLine('[20:10:00] [Render thread/INFO]: [CHAT] Local game hosted on port 54321')?.port).toBe(54321);
    expect(parseLanPortFromLogLine('[20:10:00] [Render thread/INFO]: [CHAT] 本地游戏已在端口 51234 上开启')?.port).toBe(51234);
    expect(parseLanPortFromLogLine('[20:10:00] [Render thread/INFO]: Started serving on 58888')?.port).toBe(58888);
    expect(() => assertUsableLanPort(25599)).toThrow();
  });

  it('translates Electron IPC & backend error codes into clean Chinese messages', () => {
    expect(formatErrorMessage(new Error("Error invoking remote method 'launcher:content:search': Error: content_provider_unconfigured")))
      .toContain('CurseForge API Key');
    expect(formatErrorMessage(new Error('MICROSOFT_GAME_NOT_OWNED'))).toContain('未拥有 Minecraft Java 版');
    expect(formatErrorMessage(new Error('launcher_java_required'))).toContain('Java');
    expect(formatErrorMessage(null, '兜底提示')).toBe('兜底提示');
  });

  it('localizes mods, modpacks, shaders and resourcepacks with Chinese titles, search aliases, and MCIM descriptions', async () => {
    const fixtures = await loadBundledMcmodFixtures();
    expect(lookupMcmodProject(fixtures, { slug: 'sodium', title: 'Sodium', kind: 'mod' })?.name).toBe('钠');
    expect(lookupMcmodProject(fixtures, { slug: 'fabulously-optimized', title: 'Fabulously Optimized', kind: 'modpack' })?.name).toBe('难以置信的优化');
    expect(lookupMcmodProject(fixtures, { slug: 'bsl-shaders', title: 'BSL Shaders', kind: 'shader' })?.name).toBe('BSL 光影');
    expect(lookupMcmodProject(fixtures, { slug: 'fresh-animations', title: 'Fresh Animations', kind: 'resourcepack' })?.name).toBe('鲜活生物动画');

    expect(resolveMcmodSearchQueries(fixtures, '互补', 'shader')[0]).toMatch(/Complementary/i);
    expect(resolveMcmodSearchQueries(fixtures, '暗黑', 'resourcepack')).toContain('dark');

    // Verify ContentProviderClient enriches default browse lists with both Chinese titles & MCIM Chinese descriptions, and caches results
    let searchCalls = 0;
    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/modrinth/v2/search')) {
        searchCalls += 1;
        return new Response(JSON.stringify({
          offset: 0,
          limit: 20,
          total_hits: 1,
          hits: [{
            project_id: 'HVnmMxH1',
            slug: 'complementary-reimagined',
            title: 'Complementary Shaders - Reimagined',
            description: 'Preserving the elements of Minecraft with exceptional quality.',
            project_type: 'shader',
            downloads: 50_000_000
          }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/translate/modrinth')) {
        return new Response(JSON.stringify([
          { project_id: 'HVnmMxH1', translated: '在保持 Minecraft 原版风格的基础上提供卓越画质的光影包。' }
        ]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('not found', { status: 404 });
    };

    const client = new ContentProviderClient({ fetch: fakeFetch, mcmodCatalog: fixtures });
    const res1 = await client.search({ provider: 'modrinth', kind: 'shader', query: '', offset: 0 });
    expect(res1.projects[0]?.chineseTitle).toContain('互补光影');
    expect(res1.projects[0]?.chineseDescription).toContain('卓越画质');
    expect(searchCalls).toBe(1);

    // Repeat identical search hits in-memory cache (0 additional network calls)
    const res2 = await client.search({ provider: 'modrinth', kind: 'shader', query: '', offset: 0 });
    expect(res2.projects[0]?.chineseDescription).toContain('卓越画质');
    expect(searchCalls).toBe(1);
  });
});
