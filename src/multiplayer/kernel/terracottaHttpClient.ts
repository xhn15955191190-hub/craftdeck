/**
 * Terracotta HTTP API client (unmodified binary).
 * Endpoints documented by upstream / HMCL integration:
 *   GET /state
 *   GET /state/ide
 *   GET /state/scanning?player=&public_nodes=  (v0.4.2: room|player|public_nodes only — NO port)
 *   GET /state/guesting?room=&player=&public_nodes=
 *   GET /panic?peaceful=true  (process exit 0; used to stop detached --hmcl2 worker)
 *
 * host-ok / host-starting JSON in v0.4.2 do NOT include the LAN game port.
 * Field shapes may evolve with upstream; we keep parsing defensive.
 */

export type TerracottaFetch = (
  url: string,
  init?: { method?: string; signal?: AbortSignal }
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown>; text: () => Promise<string> }>;

export type TerracottaHttpClientOptions = {
  baseUrl: string;
  fetchImpl?: TerracottaFetch;
  timeoutMs?: number;
};

export class TerracottaHttpClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: TerracottaFetch;
  private readonly timeoutMs: number;

  constructor(options: TerracottaHttpClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.fetchImpl = options.fetchImpl ?? defaultFetch;
    this.timeoutMs = options.timeoutMs ?? 4_500;
  }

  async getState(): Promise<unknown> {
    return this.getJson('/state');
  }

  /** State-changing endpoints in v0.4.2 return HTTP 200 with an empty body. */
  async goIdle(timeoutMs?: number): Promise<void> {
    await this.getEmptyOk('/state/ide', timeoutMs);
  }

  /**
   * Host path: start scanning local LAN worlds → hosting.
   * Terracotta v0.4.2 accepts player / room / public_nodes only — there is no port pin.
   */
  async startScanning(options?: { player?: string; room?: string }): Promise<void> {
    const params = new URLSearchParams();
    if (options?.player?.trim()) params.set('player', options.player.trim());
    if (options?.room?.trim()) params.set('room', options.room.trim());
    const q = params.toString();
    await this.getEmptyOk(q ? `/state/scanning?${q}` : '/state/scanning');
  }

  /**
   * Ask the running worker to exit (shuts down detached Windows --hmcl2).
   * @returns true only when the HTTP call completed with ok; false on any failure
   * so callers can fall back to owned localhost listener kill.
   */
  async shutdownPeaceful(timeoutMs?: number): Promise<boolean> {
    try {
      await this.request('/panic?peaceful=true', timeoutMs);
      return true;
    } catch {
      // Connection reset often means the worker already exited, but we cannot tell
      // that apart from a failed request — return false so stop can use killPort.
      return false;
    }
  }

  /** Guest path: join by Scaffolding room code. */
  async startGuesting(roomCode: string): Promise<void> {
    const q = encodeURIComponent(roomCode);
    await this.getEmptyOk(`/state/guesting?room=${q}`);
  }

  private async getJson(path: string): Promise<unknown> {
    const res = await this.request(path);
    const text = await res.text().catch(() => '');
    if (!text.trim()) {
      throw new Error(`TERRACOTTA_HTTP_EMPTY_JSON:${path}`);
    }
    try {
      return JSON.parse(text) as unknown;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`TERRACOTTA_HTTP_BAD_JSON:${detail}`);
    }
  }

  private async getEmptyOk(path: string, timeoutMs?: number): Promise<void> {
    await this.request(path, timeoutMs);
  }

  private async request(
    path: string,
    timeoutMsOverride?: number
  ): Promise<{ ok: boolean; status: number; text: () => Promise<string> }> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMsOverride ?? this.timeoutMs);
    try {
      const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: 'GET',
        signal: ctrl.signal
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`TERRACOTTA_HTTP_${res.status}:${body.slice(0, 200)}`);
      }
      return res;
    } finally {
      clearTimeout(timer);
    }
  }
}

async function defaultFetch(
  url: string,
  init?: { method?: string; signal?: AbortSignal }
): Promise<{ ok: boolean; status: number; json: () => Promise<unknown>; text: () => Promise<string> }> {
  const res = await fetch(url, { method: init?.method ?? 'GET', signal: init?.signal });
  return {
    ok: res.ok,
    status: res.status,
    json: () => res.json(),
    text: () => res.text()
  };
}

/** Best-effort extract of join host/port from opaque state JSON. */
export function extractJoinAddress(state: unknown): { host: string; port: number } | null {
  if (!state || typeof state !== 'object') return null;
  const obj = state as Record<string, unknown>;

  if (typeof obj.state === 'string' && obj.state !== 'guest-ok') {
    return null;
  }

  // Pinned v0.4.2 guest-ok: { state: 'guest-ok', url: '127.0.0.1:PORT' | '127.0.0.1' }
  if (typeof obj.state === 'string' && obj.state === 'guest-ok') {
    const fromUrl = parseGuestOkUrl(obj.url);
    if (fromUrl) return fromUrl;
  }

  const candidates = [obj, obj.state, obj.data, obj.guesting, obj.room];
  for (const c of candidates) {
    if (!c || typeof c !== 'object') continue;
    const rec = c as Record<string, unknown>;
    const fromUrl = parseGuestOkUrl(rec.url);
    if (fromUrl) return fromUrl;
    const host = pickString(rec, ['host', 'serverHost', 'ip', 'address', 'serverAddress']);
    const port = pickPort(rec, ['port', 'serverPort', 'mcPort', 'gamePort']);
    if (host && port != null) return { host, port };
    const combined = pickString(rec, ['server', 'endpoint', 'target']);
    if (combined) {
      const parsed = splitHostPort(combined) ?? parseGuestOkUrl(combined);
      if (parsed) return parsed;
    }
  }
  return null;
}


/**
 * Best-effort extract of the LAN game port the kernel actually hosted.
 * Note: pinned Terracotta v0.4.2 host-ok / host-starting responses omit the port;
 * a null result means "unreported by upstream", not "matches request".
 */
export function extractHostLanPort(state: unknown): number | null {
  if (!state || typeof state !== 'object') return null;
  const obj = state as Record<string, unknown>;
  // Only trust explicit numeric port fields — never invent from room codes.
  for (const c of [obj, obj.data, obj.hosting]) {
    if (!c || typeof c !== 'object') continue;
    const rec = c as Record<string, unknown>;
    const port = pickPort(rec, ['port', 'lanPort', 'gamePort', 'mcPort', 'serverPort']);
    if (port != null) return port;
  }
  return null;
}
export function extractRoomCode(state: unknown): string | null {
  if (!state || typeof state !== 'object') return null;
  const obj = state as Record<string, unknown>;
  for (const c of [obj, obj.state, obj.data, obj.hosting, obj.room]) {
    if (!c || typeof c !== 'object') continue;
    const rec = c as Record<string, unknown>;
    const code = pickString(rec, ['room', 'roomCode', 'invite', 'inviteCode', 'code']);
    if (code) return code;
  }
  return null;
}

/** Upstream host success state for pinned v0.4.2. */
export function isHostOkState(state: unknown): boolean {
  return readStateName(state) === 'host-ok';
}

export function isHostStartingState(state: unknown): boolean {
  return readStateName(state) === 'host-starting';
}

export function isExceptionState(state: unknown): boolean {
  return readStateName(state) === 'exception';
}

export function readStateName(state: unknown): string | null {
  if (!state || typeof state !== 'object') return null;
  const obj = state as Record<string, unknown>;
  return typeof obj.state === 'string' ? obj.state : null;
}

/** Parse guest-ok url: '127.0.0.1:PORT' or bare '127.0.0.1' (default MC port 25565). */
export function parseGuestOkUrl(value: unknown): { host: string; port: number } | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();
  if (!trimmed.includes(':')) {
    // Upstream omits port when it is the Minecraft default.
    if (trimmed === '127.0.0.1' || trimmed === 'localhost') {
      return { host: trimmed, port: 25565 };
    }
    // Bare IPv4 / hostname without port → default MC port.
    if (/^[A-Za-z0-9._-]+$/.test(trimmed)) {
      return { host: trimmed, port: 25565 };
    }
    return null;
  }
  return splitHostPort(trimmed);
}

function pickString(rec: Record<string, unknown>, keys: string[]): string | null {
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

function pickPort(rec: Record<string, unknown>, keys: string[]): number | null {
  for (const k of keys) {
    const v = rec[k];
    const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
    if (Number.isInteger(n) && n >= 1 && n <= 65535) return n;
  }
  return null;
}

function splitHostPort(value: string): { host: string; port: number } | null {
  const trimmed = value.trim();
  if (trimmed.startsWith('[')) {
    const m = /^\[([^\]]+)\]:(\d+)$/.exec(trimmed);
    if (!m) return null;
    const port = Number(m[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host: m[1]!, port };
  }
  const idx = trimmed.lastIndexOf(':');
  if (idx <= 0 || trimmed.indexOf(':') !== idx) return null;
  const host = trimmed.slice(0, idx);
  const portText = trimmed.slice(idx + 1);
  if (!/^\d+$/.test(portText)) return null;
  const port = Number(portText);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

