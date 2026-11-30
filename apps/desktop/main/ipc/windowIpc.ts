import { dialog, ipcMain, shell } from 'electron';
import { z } from 'zod';
import type { MainIpcContext } from '../main.js';

const openExternalSchema = z.object({ url: z.string().url().max(2048) }).strict();

export function registerWindowIpc(ctx: MainIpcContext): void {
  const { requireTrustedMainWindowFrame } = ctx;

  ipcMain.handle('window:isMaximized', async (event) => {
    requireTrustedMainWindowFrame(event);
    return Boolean(ctx.mainWindow && !ctx.mainWindow.isDestroyed() && ctx.mainWindow.isMaximized());
  });

  ipcMain.handle('window:minimize', async (event) => {
    requireTrustedMainWindowFrame(event);
    ctx.mainWindow?.minimize();
  });

  ipcMain.handle('window:toggleMaximize', async (event) => {
    requireTrustedMainWindowFrame(event);
    const win = ctx.mainWindow;
    if (!win || win.isDestroyed()) return false;
    if (win.isMaximized()) {
      win.unmaximize();
      return false;
    }
    win.maximize();
    return true;
  });

  ipcMain.handle('window:close', async (event) => {
    requireTrustedMainWindowFrame(event);
    ctx.mainWindow?.close();
  });

  ipcMain.handle('dialog:selectDirectory', async (event) => {
    requireTrustedMainWindowFrame(event);
    const win = ctx.mainWindow;
    if (!win || win.isDestroyed()) return null;
    const res = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
    return res.canceled ? null : (res.filePaths[0] ?? null);
  });

  ipcMain.handle('dialog:selectFile', async (event, filters?: Array<{ name: string; extensions: string[] }>) => {
    requireTrustedMainWindowFrame(event);
    const win = ctx.mainWindow;
    if (!win || win.isDestroyed()) return null;
    const safeFilters = Array.isArray(filters)
      ? filters.slice(0, 8).map((f) => ({
          name: String(f?.name ?? 'File').slice(0, 60),
          extensions: Array.isArray(f?.extensions) ? f.extensions.map((ext) => String(ext).slice(0, 16)).slice(0, 12) : []
        }))
      : undefined;
    const res = await dialog.showOpenDialog(win, {
      properties: ['openFile'],
      ...(safeFilters?.length ? { filters: safeFilters } : {})
    });
    return res.canceled ? null : (res.filePaths[0] ?? null);
  });

  ipcMain.handle('dialog:selectSaveMrpack', async (event, suggestedName?: string) => {
    requireTrustedMainWindowFrame(event);
    const win = ctx.mainWindow;
    if (!win || win.isDestroyed()) return null;
    const cleanName = typeof suggestedName === 'string' && suggestedName.trim()
      ? `${suggestedName.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 80)}.mrpack`
      : 'modpack.mrpack';
    const res = await dialog.showSaveDialog(win, {
      defaultPath: cleanName,
      filters: [{ name: 'Modrinth 整合包 (.mrpack)', extensions: ['mrpack'] }]
    });
    return res.canceled ? null : (res.filePath ?? null);
  });

  ipcMain.handle('desktop:external-link:open', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const parsed = openExternalSchema.safeParse(payload);
    if (!parsed.success) return { ok: false as const, reason: 'invalid_url' };
    const url = new URL(parsed.data.url);
    if (url.protocol !== 'https:' || url.username || url.password) {
      return { ok: false as const, reason: 'protocol_forbidden' };
    }
    await shell.openExternal(url.toString());
    return { ok: true as const };
  });
}
