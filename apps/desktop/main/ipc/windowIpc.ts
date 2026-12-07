import fs from 'node:fs/promises';
import path from 'node:path';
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
    const picked = res.canceled ? null : (res.filePaths[0] ?? null);
    if (!picked) return null;
    // Guard against selecting a Windows drive root (e.g. D:\) so game files don't scatter across the root
    const resolved = path.resolve(picked);
    if (resolved === path.parse(resolved).root) {
      const suggested = path.join(resolved, '.minecraft');
      const choice = await dialog.showMessageBox(win, {
        type: 'question',
        title: '建议不要直接使用磁盘根目录',
        message: `你选择了磁盘根目录（${resolved}）`,
        detail: `直接安装在磁盘根目录会把 versions、assets、libraries 等文件散落在盘符下。建议改用子目录：${suggested}`,
        buttons: [`改用 ${suggested}（推荐）`, `仍然使用 ${resolved}`, '取消'],
        defaultId: 0,
        cancelId: 2
      });
      if (choice.response === 2) return null;
      if (choice.response === 0) {
        await fs.mkdir(suggested, { recursive: true }).catch(() => undefined);
        return suggested;
      }
    }
    return picked;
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

  ipcMain.handle('dialog:selectSaveZip', async (event, suggestedName?: string) => {
    requireTrustedMainWindowFrame(event);
    const win = ctx.mainWindow;
    if (!win || win.isDestroyed()) return null;
    const base = typeof suggestedName === 'string' && suggestedName.trim()
      ? suggestedName.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 80)
      : 'craftdeck-config-backup';
    const defaultPath = base.endsWith('.zip') ? base : `${base}.zip`;
    const res = await dialog.showSaveDialog(win, {
      defaultPath,
      filters: [{ name: 'ZIP 压缩包 (.zip)', extensions: ['zip'] }]
    });
    return res.canceled ? null : (res.filePath ?? null);
  });

  ipcMain.handle('dialog:selectSaveBat', async (event, suggestedName?: string) => {
    requireTrustedMainWindowFrame(event);
    const win = ctx.mainWindow;
    if (!win || win.isDestroyed()) return null;
    const base = typeof suggestedName === 'string' && suggestedName.trim()
      ? suggestedName.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 80)
      : 'launch-minecraft';
    const defaultPath = base.endsWith('.bat') ? base : `${base}.bat`;
    const res = await dialog.showSaveDialog(win, {
      defaultPath,
      filters: [{ name: 'Windows 启动脚本 (.bat)', extensions: ['bat'] }]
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
