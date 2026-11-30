/** Hostname + HTTP status helpers for source-event logs (no URL/query/tokens). */

type HttpFailureMeta = { origin: string; status: number; host: string; at: number; retryAfterMs?: number; retryAfterPresent?: boolean };
const recentHttpFailures: HttpFailureMeta[] = [];
const HTTP_META_TTL_MS = 10_000;
const HTTP_META_MAX = 64;

function pruneHttpFailures(now = Date.now()) {
  while (recentHttpFailures.length && now - recentHttpFailures[0]!.at > HTTP_META_TTL_MS) {
    recentHttpFailures.shift();
  }
  while (recentHttpFailures.length > HTTP_META_MAX) recentHttpFailures.shift();
}

/** Hostname only — strips URL/userinfo/query/port noise for source-event logs. */
export function sanitizeHostname(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const raw = String(value).trim();
  if (!raw) return undefined;
  try {
    if (raw.includes('://')) return new URL(raw).hostname || undefined;
  } catch { /* fall through */ }
  const noPath = raw.split('/')[0]!.split('?')[0]!.split('#')[0]!;
  const host = noPath.includes('@') ? noPath.slice(noPath.lastIndexOf('@') + 1) : noPath;
  const hostname = host.replace(/^\[/, '').replace(/\]$/, '').replace(/:\d+$/, '');
  return hostname || undefined;
}

/** Record an HTTP error status seen on the wire (no URL/query/tokens). */
export function noteHttpFailureMeta(origin: string, status: number, host: string, retryAfterMs?: number, retryAfterPresent?: boolean): void {
  if (!Number.isFinite(status) || status < 400) return;
  const safeHost = sanitizeHostname(host) ?? sanitizeHostname(origin) ?? '';
  if (!safeHost) return;
  const entry: HttpFailureMeta = { origin, status: Math.floor(status), host: safeHost, at: Date.now() };
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    entry.retryAfterMs = Math.floor(retryAfterMs);
  }
  if (typeof retryAfterPresent === 'boolean') entry.retryAfterPresent = retryAfterPresent;
  recentHttpFailures.push(entry);
  pruneHttpFailures();
}

/** Consume one matching HTTP failure meta for `origin` (FIFO). */
export function consumeHttpFailureMeta(origin: string): { status?: number; host?: string; retryAfterMs?: number; retryAfterPresent?: boolean } {
  pruneHttpFailures();
  const idx = recentHttpFailures.findIndex((entry) => entry.origin === origin);
  if (idx < 0) return {};
  const [entry] = recentHttpFailures.splice(idx, 1);
  if (!entry) return {};
  return {
    status: entry.status,
    host: entry.host,
    ...(entry.retryAfterMs !== undefined ? { retryAfterMs: entry.retryAfterMs } : {}),
    ...(entry.retryAfterPresent !== undefined ? { retryAfterPresent: entry.retryAfterPresent } : {})
  };
}

/** Test-only: drop any leftover HTTP failure meta between cases. */
export function clearHttpFailureMetaForTests(): void {
  recentHttpFailures.length = 0;
}
