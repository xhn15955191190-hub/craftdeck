import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import {
  isDesktopNavigationAllowed,
  type DesktopRendererLoadTarget
} from '../../../../src/desktop/desktopRuntimeSecurity.js';
import type { LauncherIpcError, LauncherIpcResult } from '../../../../src/desktop/ipcValidation.js';

export type TrustedSenderContext = {
  getMainWindow: () => BrowserWindow | undefined;
  getManagedRendererTarget: (webContentsId: number) => DesktopRendererLoadTarget | undefined;
  toLauncherIpcError: (error: unknown) => LauncherIpcError;
};

export function createTrustedSenderHelpers(ctx: TrustedSenderContext) {
  function isTrustedMainWindowSender(event: IpcMainInvokeEvent): boolean {
    const mainWindow = ctx.getMainWindow();
    return Boolean(
      mainWindow
      && !mainWindow.isDestroyed()
      && !mainWindow.webContents.isDestroyed()
      && event.sender.id === mainWindow.webContents.id
    );
  }

  function requireTrustedMainWindowFrame(event: IpcMainInvokeEvent): void {
    const target = ctx.getManagedRendererTarget(event.sender.id);
    if (
      !isTrustedMainWindowSender(event)
      || !target
      || event.senderFrame === null
      || event.senderFrame !== event.sender.mainFrame
      || !isDesktopNavigationAllowed(target, event.senderFrame.url, true)
    ) {
      throw new Error('Operation requires the trusted main window frame');
    }
  }

  async function withLauncherIpcResult<T>(operation: () => Promise<T> | T): Promise<LauncherIpcResult<T>> {
    try {
      return { ok: true, data: await operation() };
    } catch (error) {
      return { ok: false, error: ctx.toLauncherIpcError(error) };
    }
  }

  async function withTrustedMainWindowIpcResult<T>(
    event: IpcMainInvokeEvent,
    operation: () => Promise<T> | T
  ): Promise<LauncherIpcResult<T>> {
    return withLauncherIpcResult(() => {
      requireTrustedMainWindowFrame(event);
      return operation();
    });
  }

  return {
    requireTrustedMainWindowFrame,
    withLauncherIpcResult,
    withTrustedMainWindowIpcResult
  };
}
