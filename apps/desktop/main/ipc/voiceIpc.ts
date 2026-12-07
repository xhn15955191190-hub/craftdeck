import { BrowserWindow, globalShortcut, ipcMain } from 'electron';
import type { MainIpcContext } from '../main.js';

let registeredMuteShortcut: string | null = null;
let overlayWindow: BrowserWindow | null = null;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildOverlayHtml(speakers: Array<{ name: string; speaking: boolean; muted: boolean }>): string {
  const rows = speakers
    .slice(0, 6)
    .map((s) => {
      const dotColor = s.muted ? '#ef4444' : s.speaking ? '#2459d6' : '#9aa1ad';
      const borderColor = s.speaking ? 'rgba(36, 89, 214, 0.7)' : 'rgba(255, 255, 255, 0.14)';
      return `<div class="pill" style="border-color:${borderColor}"><span class="dot" style="background:${dotColor}"></span><span class="name">${escapeHtml(s.name)}</span></div>`;
    })
    .join('');

  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;padding:0;background:transparent;overflow:hidden;font-family:"Segoe UI","Microsoft YaHei UI",sans-serif;user-select:none;}
    .wrap{display:flex;flex-direction:column;gap:5px;padding:6px;}
    .pill{display:inline-flex;align-items:center;gap:7px;max-width:200px;padding:4px 10px;border-radius:999px;background:rgba(17,19,24,0.76);border:1px solid rgba(255,255,255,0.14);color:#f4f6fa;font-size:12px;font-weight:500;}
    .dot{width:8px;height:8px;border-radius:999px;flex:none;}
    .name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
  </style></head><body><div class="wrap">${rows}</div></body></html>`;
}

export function disposeVoiceIpc(): void {
  if (registeredMuteShortcut) {
    try {
      globalShortcut.unregister(registeredMuteShortcut);
    } catch {
      /* ignore */
    }
    registeredMuteShortcut = null;
  }
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.destroy();
  }
  overlayWindow = null;
}

export function registerVoiceIpc(ctx: MainIpcContext): void {
  const { requireTrustedMainWindowFrame } = ctx;

  ipcMain.handle('voice:hotkey:set', (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const enabled = raw.enabled === true;
    const accelerator = typeof raw.accelerator === 'string' && raw.accelerator.trim()
      ? raw.accelerator.trim().slice(0, 48)
      : 'CommandOrControl+Shift+M';

    if (registeredMuteShortcut) {
      try {
        globalShortcut.unregister(registeredMuteShortcut);
      } catch {
        /* ignore */
      }
      registeredMuteShortcut = null;
    }

    if (!enabled) {
      return { registered: false, accelerator: '' };
    }

    try {
      const ok = globalShortcut.register(accelerator, () => {
        const win = ctx.mainWindow;
        if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.send('voice:hotkey:toggleMute');
        }
      });
      if (ok) {
        registeredMuteShortcut = accelerator;
      }
      return { registered: ok, accelerator: ok ? accelerator : '' };
    } catch {
      return { registered: false, accelerator: '' };
    }
  });

  ipcMain.handle('voice:overlay:update', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const visible = raw.visible === true;
    const speakersRaw = Array.isArray(raw.speakers) ? raw.speakers : [];
    const speakers = speakersRaw
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .slice(0, 6)
      .map((item) => ({
        name: typeof item.name === 'string' ? item.name.slice(0, 32) : 'Player',
        speaking: item.speaking === true,
        muted: item.muted === true
      }));

    if (!visible || speakers.length === 0) {
      if (overlayWindow && !overlayWindow.isDestroyed()) {
        overlayWindow.hide();
      }
      return { visible: false };
    }

    if (!overlayWindow || overlayWindow.isDestroyed()) {
      overlayWindow = new BrowserWindow({
        width: 230,
        height: 220,
        x: 16,
        y: 16,
        frame: false,
        transparent: true,
        resizable: false,
        movable: false,
        focusable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        hasShadow: false,
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false
        }
      });
      overlayWindow.setIgnoreMouseEvents(true, { forward: true });
      overlayWindow.setAlwaysOnTop(true, 'screen-saver');
      overlayWindow.on('closed', () => {
        overlayWindow = null;
      });
    }

    const html = buildOverlayHtml(speakers);
    await overlayWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    if (overlayWindow && !overlayWindow.isDestroyed() && !overlayWindow.isVisible()) {
      overlayWindow.showInactive();
    }
    return { visible: true };
  });
}
