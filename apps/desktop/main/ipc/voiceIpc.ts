import { BrowserWindow, globalShortcut, ipcMain } from 'electron';
import type { MainIpcContext } from '../main.js';

let registeredMuteShortcut: string | null = null;
let overlayWindow: BrowserWindow | null = null;
let lastOverlayHtml = '';

const VALID_MODIFIERS = new Set(['commandorcontrol', 'cmdorctrl', 'control', 'ctrl', 'alt', 'shift', 'super', 'meta', 'command', 'cmd']);
const RESERVED_SHORTCUTS = new Set([
  'commandorcontrol+c', 'ctrl+c', 'control+c',
  'commandorcontrol+v', 'ctrl+v', 'control+v',
  'commandorcontrol+x', 'ctrl+x', 'control+x',
  'commandorcontrol+a', 'ctrl+a', 'control+a',
  'commandorcontrol+z', 'ctrl+z', 'control+z',
  'commandorcontrol+w', 'ctrl+w', 'control+w',
  'commandorcontrol+q', 'ctrl+q', 'control+q',
  'alt+f4', 'alt+tab'
]);
const FUNCTION_KEY_RE = /^f([1-9]|1[0-9]|2[0-4])$/i;
const VALID_FINAL_KEY_RE = /^([a-z0-9]|f([1-9]|1[0-9]|2[0-4])|num[0-9]|plus|minus|up|down|left|right|home|end|pageup|pagedown|insert|delete|scrolllock|pause|printscreen|`|-|=|\[|\]|\\|;|'|,|\.|\/)$/i;

export function isSafeVoiceHotkeyAccelerator(accelerator: string): boolean {
  const clean = accelerator.trim();
  if (!clean || clean.length > 48) return false;
  const parts = clean.split('+').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0 || parts.length > 4) return false;
  const normalized = parts.map((p) => p.toLowerCase()).join('+');
  if (RESERVED_SHORTCUTS.has(normalized)) return false;
  if (parts.length === 1) {
    return FUNCTION_KEY_RE.test(parts[0]!);
  }
  const key = parts[parts.length - 1]!;
  const mods = parts.slice(0, -1);
  if (!mods.every((m) => VALID_MODIFIERS.has(m.toLowerCase()))) return false;
  return VALID_FINAL_KEY_RE.test(key);
}

function sanitizeSpeakerName(raw: unknown): string {
  if (typeof raw !== 'string') return 'Player';
  // Strip ASCII control chars & Unicode bidi override characters
  const stripped = raw
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim()
    .slice(0, 32);
  return stripped || 'Player';
}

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

  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';"><style>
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
  lastOverlayHtml = '';
}

function isSafePublicRelayUrl(raw: string): URL | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'wss:' && u.protocol !== 'https:') return null;
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
      host === 'localhost'
      || host === '::1'
      || host === '0.0.0.0'
      || host.endsWith('.local')
      || host.endsWith('.internal')
      || /^127\./.test(host)
      || /^10\./.test(host)
      || /^192\.168\./.test(host)
      || /^169\.254\./.test(host)
      || /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
      || /^(fc|fd|fe80)/i.test(host)
    ) {
      return null;
    }
    return u;
  } catch {
    return null;
  }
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

    if (!isSafeVoiceHotkeyAccelerator(accelerator)) {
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
        name: sanitizeSpeakerName(item.name),
        speaking: item.speaking === true,
        muted: item.muted === true
      }));

    if (!visible || speakers.length === 0) {
      if (overlayWindow && !overlayWindow.isDestroyed()) {
        overlayWindow.destroy();
      }
      overlayWindow = null;
      lastOverlayHtml = '';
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
          nodeIntegration: false,
          nodeIntegrationInWorker: false,
          nodeIntegrationInSubFrames: false,
          javascript: false,
          webSecurity: true,
          allowRunningInsecureContent: false,
          webviewTag: false,
          navigateOnDragDrop: false,
          partition: 'overlay-ephemeral'
        }
      });
      overlayWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      overlayWindow.webContents.on('will-navigate', (navEvent, navUrl) => {
        if (!navUrl.startsWith('data:text/html;charset=utf-8,')) {
          navEvent.preventDefault();
        }
      });
      overlayWindow.setIgnoreMouseEvents(true, { forward: true });
      overlayWindow.setAlwaysOnTop(true, 'screen-saver');
      overlayWindow.on('closed', () => {
        overlayWindow = null;
        lastOverlayHtml = '';
      });
    }

    const html = buildOverlayHtml(speakers);
    if (html !== lastOverlayHtml) {
      lastOverlayHtml = html;
      try {
        await overlayWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
      } catch {
        /* ignore aborted navigation from newer update */
      }
    }
    if (overlayWindow && !overlayWindow.isDestroyed() && !overlayWindow.isVisible()) {
      overlayWindow.showInactive();
    }
    return { visible: true };
  });

  ipcMain.handle('voice:relay:ice', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const signalingUrl = typeof raw.signalingUrl === 'string' ? raw.signalingUrl.trim() : '';
    const parsed = isSafePublicRelayUrl(signalingUrl);
    if (!parsed) return { iceServers: [] };

    const turnEndpoint = new URL(`https://${parsed.host}/turn`);
    const token = parsed.searchParams.get('token');
    if (token) turnEndpoint.searchParams.set('token', token);

    try {
      const res = await fetch(turnEndpoint.toString(), {
        method: 'POST',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(4_000)
      });
      if (!res.ok) return { iceServers: [] };
      const json = (await res.json()) as { iceServers?: unknown };
      const list = Array.isArray(json?.iceServers) ? json.iceServers : [];
      const sanitized = list
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .slice(0, 8)
        .map((item) => {
          const urlsRaw = Array.isArray(item.urls) ? item.urls : typeof item.urls === 'string' ? [item.urls] : [];
          const urls = urlsRaw
            .filter((u): u is string => typeof u === 'string' && /^(turns?|stuns?):[^\s"'<>]+$/i.test(u.trim()))
            .slice(0, 6);
          if (!urls.length) return null;
          return {
            urls,
            ...(typeof item.username === 'string' && item.username.length <= 256 ? { username: item.username } : {}),
            ...(typeof item.credential === 'string' && item.credential.length <= 512 ? { credential: item.credential } : {})
          };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null);
      return { iceServers: sanitized };
    } catch {
      return { iceServers: [] };
    }
  });
}
