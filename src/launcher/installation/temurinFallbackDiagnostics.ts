/**
 * Scrub Temurin fallback detail for logs: paths (incl. spaces + UNC) and URLs.
 * Network error codes prefer errno / UND_ERR_* over a generic temurin_failed.
 */

const NETWORK_CODE_MARKERS = [
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_ABORTED',
  'UND_ERR_RESPONSE_STATUS_CODE',
  'UND_ERR_DESTROYED'
] as const;

/**
 * Path ends at double quotes, line breaks, URL tails, or a conjunction that
 * introduces another Windows path. Apostrophes are not mid-path terminators
 * (O'Connor). A closing ' is preserved when the path itself was single-quoted.
 */
const PATH_TAIL_STOP = /["\r\n]|\s+and\s(?=\\\\|[A-Za-z]:[\\/])|\s+via\s|,\s*(?:https?|file):\/\/|\s+(?:https?|file):\/\/|$/i;
const SINGLE_QUOTE_CLOSER = /'(?=$|[\s"',;:)\]}])/g;

function findSingleQuoteCloser(from: string, limit: number): number | undefined {
  SINGLE_QUOTE_CLOSER.lastIndex = 0;
  let quote: RegExpExecArray | null;
  while ((quote = SINGLE_QUOTE_CLOSER.exec(from)) !== null) {
    if (quote.index >= limit) break;
    // Conservative: an apostrophe is interior when the path continues after
    // it. More path segments (slash/backslash) or a later quote before the tail
    // stop mean this quote cannot be the closing one (e.g. Clients' Files),
    // so keep scanning instead of leaking the rest of the path.
    const rest = from.slice(quote.index + 1, limit);
    if (rest.includes('\\') || rest.includes('/') || rest.includes("'")) continue;
    return quote.index;
  }
  return undefined;
}

function takePathLength(slice: string, minPrefix: number, closeOnSingleQuote: boolean): number {
  const from = slice.slice(minPrefix);
  let stopAt = from.length;
  const m = PATH_TAIL_STOP.exec(from);
  if (m && m.index !== undefined) stopAt = Math.min(stopAt, m.index);
  if (closeOnSingleQuote) {
    const closer = findSingleQuoteCloser(from, stopAt);
    if (closer !== undefined) stopAt = Math.min(stopAt, closer);
  }
  return minPrefix + Math.max(0, stopAt);
}

function isSingleQuotedAt(detailRaw: string, pathStart: number): boolean {
  return pathStart > 0 && detailRaw[pathStart - 1] === "'";
}

function redactWindowsPaths(detailRaw: string): string {
  let out = '';
  let i = 0;
  while (i < detailRaw.length) {
    if (detailRaw.startsWith('\\\\', i)) {
      const n = takePathLength(detailRaw.slice(i), 2, isSingleQuotedAt(detailRaw, i));
      if (n > 2) {
        out += '[path]';
        i += n;
        continue;
      }
    }
    const drive = detailRaw.slice(i, i + 3);
    const prevChar = i > 0 ? detailRaw[i - 1]! : '';
    if (/^[A-Za-z]:[\\/]$/.test(drive) && !/[A-Za-z0-9]/.test(prevChar) && detailRaw[i + 3] !== '/') {
      const n = takePathLength(detailRaw.slice(i), 3, isSingleQuotedAt(detailRaw, i));
      if (n > 3) {
        out += '[path]';
        i += n;
        continue;
      }
    }
    out += detailRaw[i]!;
    i += 1;
  }
  return out;
}

export function scrubTemurinFallbackDetail(detailRaw: string): string {
  return redactWindowsPaths(detailRaw)
    .replace(/(?:https?|file):\/\/\S+/gi, '[url]')
    .slice(0, 160);
}

function codeFromUnknown(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const code = (value as { code?: unknown }).code;
  if (typeof code === 'string' && code && !code.includes(' ') && code.length <= 64) return code;
  return undefined;
}

export function temurinFallbackErrorCode(error: unknown): string {
  const direct = codeFromUnknown(error);
  if (direct && direct !== 'temurin_failed') return direct.slice(0, 64);

  const cause = error && typeof error === 'object' ? (error as { cause?: unknown }).cause : undefined;
  const fromCause = codeFromUnknown(cause);
  if (fromCause) return fromCause.slice(0, 64);

  const nested = cause && typeof cause === 'object' ? (cause as { cause?: unknown }).cause : undefined;
  const fromNested = codeFromUnknown(nested);
  if (fromNested) return fromNested.slice(0, 64);

  const msg = error instanceof Error ? error.message : String(error ?? '');
  for (const marker of NETWORK_CODE_MARKERS) {
    if (msg.includes(marker)) return marker;
  }
  if (direct) return direct.slice(0, 64);
  return 'temurin_failed';
}