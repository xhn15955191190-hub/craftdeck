import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { readBackupArchiveEntries } from '../src/desktop/backupService.js';
import { analyzeCrashLocally } from '../src/launcher/crashAnalyzer.js';
import { launcherSettingsSchema } from '../src/launcher/launcherSchemas.js';
import { writeStreamingZip } from '../src/launcher/streamingBackupZip.js';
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
});
