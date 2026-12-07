import { app, ipcMain, BrowserWindow } from 'electron';
import {
  MULTIPLAYER_IPC,
  multiplayerFeedLogLineSchema,
  multiplayerHostContinueSchema,
  multiplayerHostStartSchema,
  multiplayerJoinStartSchema,
  type MultiplayerIpcResult
} from '../../../../src/multiplayer/multiplayerSchemas.js';
import { MultiplayerSession } from '../../../../src/multiplayer/MultiplayerSession.js';
import { createDefaultMultiplayerKernel } from '../../../../src/multiplayer/kernel/createDefaultKernel.js';
import type { MultiplayerKernel } from '../../../../src/multiplayer/kernel/types.js';
import { MultiplayerError, type MultiplayerErrorCode } from '../../../../src/multiplayer/errors.js';
import type { MainIpcContext } from '../main.js';

export type MultiplayerIpcDeps = {
  createKernel?: () => MultiplayerKernel;
  getHostPlayerName?: () => string | Promise<string>;
  isMultiplayerEnabled?: () => boolean | Promise<boolean>;
  userDataPath?: string;
};

type MultiplayerIpcContext = Pick<MainIpcContext, 'requireTrustedMainWindowFrame'> &
  Partial<Pick<MainIpcContext, 'quitCleanupPromise' | 'getMultiplayerHostPlayerName' | 'isMultiplayerEnabled'>>;

let session: MultiplayerSession | null = null;
let sessionInitInFlight: Promise<MultiplayerSession> | null = null;
let isDisposing = false;
let disposeInFlight: Promise<void> | null = null;

function assertNotExiting(ctx: MultiplayerIpcContext): void {
  if (isDisposing || ctx.quitCleanupPromise) {
    throw new MultiplayerError('SESSION_IDLE', '应用正在退出');
  }
}

async function assertEnabled(ctx: MultiplayerIpcContext, deps: MultiplayerIpcDeps): Promise<void> {
  const check = deps.isMultiplayerEnabled ?? ctx.isMultiplayerEnabled;
  if (!check) return;
  const enabled = await check();
  if (!enabled) {
    throw new MultiplayerError('SESSION_IDLE', '请先在「设置 → 实验室」开启一键联机功能');
  }
}

async function getSession(
  ctx: MultiplayerIpcContext,
  deps: MultiplayerIpcDeps
): Promise<MultiplayerSession> {
  assertNotExiting(ctx);
  await assertEnabled(ctx, deps);
  assertNotExiting(ctx);
  if (session) return session;
  if (sessionInitInFlight) return sessionInitInFlight;
  const init = (async () => {
    const hostNameRaw = deps.getHostPlayerName
      ? await deps.getHostPlayerName()
      : ctx.getMultiplayerHostPlayerName
        ? await ctx.getMultiplayerHostPlayerName()
        : 'Player';
    assertNotExiting(ctx);
    const userDataPath = deps.userDataPath ?? app.getPath('userData');
    const create =
      deps.createKernel ??
      (() =>
        createDefaultMultiplayerKernel({
          userDataPath,
          enabled: true
        }));
    const created = new MultiplayerSession({
      kernel: create(),
      defaultHostPlayerName: hostNameRaw.trim() || 'Player',
      onChange: (snapshot) => {
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
            const url = win.webContents.getURL?.() ?? '';
            if (url.startsWith('data:')) continue;
            win.webContents.send(MULTIPLAYER_IPC.event, snapshot);
          }
        }
      }
    });
    session = created;
    return created;
  })().finally(() => {
    if (sessionInitInFlight === init) sessionInitInFlight = null;
  });
  sessionInitInFlight = init;
  return init;
}

export async function feedMultiplayerLogLineIfActive(line: string, hostPlayerName?: string): Promise<void> {
  if (!session || session.getSnapshot().phase !== 'host_waiting_lan') return;
  await session.feedLogLine(line, hostPlayerName).catch(() => undefined);
}

export function resetMultiplayerSessionForTests(): void {
  session = null;
  sessionInitInFlight = null;
  disposeInFlight = null;
  isDisposing = false;
}

export function setMultiplayerSessionForTests(next: MultiplayerSession | null): void {
  session = next;
}

export async function disposeMultiplayerSession(): Promise<void> {
  isDisposing = true;
  if (disposeInFlight) return disposeInFlight;
  if (sessionInitInFlight) {
    try {
      await sessionInitInFlight;
    } catch {
      /* ignore */
    }
  }
  const current = session;
  if (!current) {
    isDisposing = false;
    return;
  }
  session = null;
  disposeInFlight = current
    .dispose()
    .catch(() => undefined)
    .finally(() => {
      disposeInFlight = null;
      isDisposing = false;
    });
  return disposeInFlight;
}

export function registerMultiplayerIpc(
  ctx: MultiplayerIpcContext,
  deps: MultiplayerIpcDeps = {}
): void {
  ipcMain.handle(MULTIPLAYER_IPC.getStatus, async (event) => {
    ctx.requireTrustedMainWindowFrame(event);
    try {
      const s = await getSession(ctx, deps);
      return {
        ok: true as const,
        snapshot: s.getSnapshot(),
        roomMeta: s.getRoomMeta(),
        serverAddress: s.getServerAddressForLaunch() ?? null,
        localAiAddress: s.getLocalAiAddress() ?? null
      };
    } catch (error) {
      return toFailure(error);
    }
  });

  ipcMain.handle(MULTIPLAYER_IPC.hostStart, async (event, payload: unknown) => {
    ctx.requireTrustedMainWindowFrame(event);
    const parsed = multiplayerHostStartSchema.safeParse(payload ?? {});
    if (!parsed.success) return fail('INVALID_REQUEST');
    try {
      const s = await getSession(ctx, deps);
      const snapshot = await s.startHost(parsed.data);
      return { ok: true as const, snapshot, inviteCode: snapshot.inviteCode ?? null };
    } catch (error) {
      return toFailure(error);
    }
  });

  ipcMain.handle(MULTIPLAYER_IPC.hostContinue, async (event, payload: unknown) => {
    ctx.requireTrustedMainWindowFrame(event);
    const parsed = multiplayerHostContinueSchema.safeParse(payload ?? {});
    if (!parsed.success) return fail('INVALID_REQUEST');
    try {
      const s = await getSession(ctx, deps);
      const snapshot = await s.continueHostWithLanPort(parsed.data.lanPort, parsed.data.hostPlayerName);
      return { ok: true as const, snapshot, inviteCode: snapshot.inviteCode ?? null };
    } catch (error) {
      return toFailure(error);
    }
  });

  ipcMain.handle(MULTIPLAYER_IPC.hostStop, async (event) => {
    ctx.requireTrustedMainWindowFrame(event);
    try {
      const s = await getSession(ctx, deps);
      return { ok: true as const, snapshot: await s.stop() };
    } catch (error) {
      return toFailure(error);
    }
  });

  ipcMain.handle(MULTIPLAYER_IPC.joinStart, async (event, payload: unknown) => {
    ctx.requireTrustedMainWindowFrame(event);
    const parsed = multiplayerJoinStartSchema.safeParse(payload ?? {});
    if (!parsed.success) return fail('INVALID_REQUEST');
    try {
      const s = await getSession(ctx, deps);
      const snapshot = await s.startJoin(parsed.data.inviteCode);
      return {
        ok: true as const,
        snapshot,
        serverAddress: s.getServerAddressForLaunch() ?? null
      };
    } catch (error) {
      return toFailure(error);
    }
  });

  ipcMain.handle(MULTIPLAYER_IPC.joinStop, async (event) => {
    ctx.requireTrustedMainWindowFrame(event);
    try {
      const s = await getSession(ctx, deps);
      return { ok: true as const, snapshot: await s.stop() };
    } catch (error) {
      return toFailure(error);
    }
  });

  ipcMain.handle(MULTIPLAYER_IPC.inviteCopy, async (event) => {
    ctx.requireTrustedMainWindowFrame(event);
    try {
      const s = await getSession(ctx, deps);
      const code = s.getInviteCode();
      if (!code) return fail('SESSION_IDLE');
      return { ok: true as const, inviteCode: code };
    } catch (error) {
      return toFailure(error);
    }
  });

  ipcMain.handle(MULTIPLAYER_IPC.feedLogLine, async (event, payload: unknown) => {
    ctx.requireTrustedMainWindowFrame(event);
    const parsed = multiplayerFeedLogLineSchema.safeParse(payload ?? {});
    if (!parsed.success) return fail('INVALID_REQUEST');
    try {
      const s = await getSession(ctx, deps);
      const snapshot = await s.feedLogLine(parsed.data.line, parsed.data.hostPlayerName);
      return {
        ok: true as const,
        snapshot: snapshot ?? s.getSnapshot(),
        continued: snapshot != null
      };
    } catch (error) {
      return toFailure(error);
    }
  });
}

function fail(code: MultiplayerErrorCode): MultiplayerIpcResult<never> {
  const err = new MultiplayerError(code);
  return { ok: false, code: err.code, message: err.message };
}

function toFailure(error: unknown): MultiplayerIpcResult<never> {
  if (error instanceof MultiplayerError) {
    return { ok: false, code: error.code, message: error.message };
  }
  if (error instanceof Error) {
    return { ok: false, code: 'INVALID_REQUEST', message: error.message || '联机操作失败' };
  }
  return { ok: false, code: 'INVALID_REQUEST', message: '联机操作失败' };
}
