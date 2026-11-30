import { createHash } from 'node:crypto';

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const MAX_TRANSLATE_CHARS = 8_000;
const MAX_CACHE_ENTRIES = 240;

type BingSession = {
  base: string;
  pageUrl: string;
  ig: string;
  key: string;
  token: string;
  cookie: string;
  expiresAt: number;
};

export type TranslateResult = {
  translated: string;
  provider: 'cached' | 'already_zh' | 'bing' | 'mymemory' | 'google' | 'none';
};

export function isPredominantlyChinese(text: string): boolean {
  const stripped = text
    .replace(/```[\s\S]*?```/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/`[^`]+`/g, '');
  const cjk = (stripped.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latin = (stripped.match(/[A-Za-z]/g) ?? []).length;
  if (latin === 0) return true;
  return cjk >= 6 && cjk / (cjk + latin * 0.35) >= 0.3;
}

export class ContentTranslator {
  private readonly fetcher: typeof fetch;
  private readonly cache = new Map<string, string>();
  private bingSession?: BingSession;
  private bingSessionPromise?: Promise<BingSession | null>;
  private bingCooldownUntil = 0;

  constructor(options: { fetch?: typeof fetch } = {}) {
    this.fetcher = options.fetch ?? fetch;
  }

  async translateMarkdown(rawText: string, signal?: AbortSignal): Promise<TranslateResult> {
    const trimmed = rawText.trim();
    if (!trimmed) return { translated: '', provider: 'already_zh' };
    if (isPredominantlyChinese(trimmed)) return { translated: trimmed, provider: 'already_zh' };

    const hash = createHash('sha256').update(trimmed).digest('hex');
    const cached = this.cache.get(hash);
    if (cached !== undefined) return { translated: cached, provider: 'cached' };

    // Keep translation bounded so massive multi-year changelogs stay snappy (~1-2s).
    const clipped = trimmed.length > MAX_TRANSLATE_CHARS
      ? `${trimmed.slice(0, MAX_TRANSLATE_CHARS).trimEnd()}\n\n…`
      : trimmed;

    // Split out fenced code blocks so code/JSON/commands are never mangled.
    const segments = splitFencedCode(clipped);
    let usedProvider: TranslateResult['provider'] = 'none';
    let attemptedNonChinese = false;
    let translatedAny = false;
    const outSegments: string[] = [];

    for (const seg of segments) {
      if (seg.isCode || !seg.text.trim() || isPredominantlyChinese(seg.text)) {
        outSegments.push(seg.text);
        continue;
      }
      attemptedNonChinese = true;
      const { masked, tokens } = maskInlineTokens(seg.text);
      const chunks = chunkParagraphs(masked, 450);
      const translatedChunks = await mapWithConcurrency(chunks, 3, async (chunk) => {
        const res = await this.translateChunk(chunk.text, signal);
        if (res.provider === 'bing' || res.provider === 'mymemory' || res.provider === 'google') {
          usedProvider = res.provider;
          translatedAny = true;
        }
        return { text: res.translated, joinWith: chunk.joinWith };
      });
      let joined = '';
      for (let i = 0; i < translatedChunks.length; i += 1) {
        const part = translatedChunks[i]!;
        joined += i === 0 ? part.text : `${part.joinWith}${part.text}`;
      }
      outSegments.push(restoreInlineTokens(joined, tokens));
    }

    const combined = outSegments.join('\n\n').trim();
    if (!attemptedNonChinese) {
      return { translated: combined || trimmed, provider: 'already_zh' };
    }
    if (translatedAny && combined) {
      this.remember(hash, combined);
      return { translated: combined, provider: usedProvider };
    }
    return { translated: trimmed, provider: 'none' };
  }

  async translateShortList(texts: string[], signal?: AbortSignal): Promise<string[]> {
    if (!texts.length) return [];
    return mapWithConcurrency(texts, 3, async (item) => {
      const clean = item.trim();
      if (!clean || isPredominantlyChinese(clean)) return item;
      const hash = createHash('sha256').update(`short:${clean}`).digest('hex');
      const hit = this.cache.get(hash);
      if (hit !== undefined) return hit;
      const res = await this.translateChunk(clean.slice(0, 450), signal);
      if (res.provider !== 'none' && res.translated) {
        this.remember(hash, res.translated);
        return res.translated;
      }
      return item;
    });
  }

  private remember(key: string, value: string): void {
    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest) this.cache.delete(oldest);
    }
    this.cache.set(key, value);
  }

  private async translateChunk(chunk: string, signal?: AbortSignal): Promise<TranslateResult> {
    if (!chunk.trim() || isPredominantlyChinese(chunk)) {
      return { translated: chunk, provider: 'already_zh' };
    }

    // 1. Bing Translator (fast after first token fetch, works reliably inside China & globally)
    if (Date.now() >= this.bingCooldownUntil) {
      try {
        const text = await this.translateViaBing(chunk, signal);
        if (text) return { translated: text, provider: 'bing' };
      } catch (error) {
        if (isAbort(error, signal)) throw error;
        this.bingSession = undefined;
        this.bingCooldownUntil = Date.now() + 60_000;
      }
    }

    // 2. MyMemory REST API (clean JSON, works globally & in China without cookies)
    try {
      const text = await this.translateViaMyMemory(chunk, signal);
      if (text) return { translated: text, provider: 'mymemory' };
    } catch (error) {
      if (isAbort(error, signal)) throw error;
    }

    // 3. Google Translate fallback
    try {
      const text = await this.translateViaGoogle(chunk, signal);
      if (text) return { translated: text, provider: 'google' };
    } catch (error) {
      if (isAbort(error, signal)) throw error;
    }

    return { translated: chunk, provider: 'none' };
  }

  private async getBingSession(signal?: AbortSignal): Promise<BingSession | null> {
    if (this.bingSession && Date.now() < this.bingSession.expiresAt) {
      return this.bingSession;
    }
    // Never bind one caller's AbortSignal to the shared session promise,
    // otherwise aborting a single caller poisons concurrent requests.
    this.bingSessionPromise ??= (async () => {
      try {
        const page = await this.fetcher('https://www.bing.com/translator', {
          headers: { 'User-Agent': BROWSER_UA },
          signal: AbortSignal.timeout(5_000)
        });
        if (!page.ok) return null;
        const rawCookies = typeof page.headers.getSetCookie === 'function'
          ? page.headers.getSetCookie()
          : (page.headers.get('set-cookie') ? [page.headers.get('set-cookie')!] : []);
        const cookie = rawCookies.map((c) => c.split(';')[0]).filter(Boolean).join('; ');
        const html = await page.text();
        const ig = /IG:"([^"]+)"/.exec(html)?.[1];
        const params = /params_AbusePreventionHelper\s*=\s*\[(\d+),"([^"]+)",/.exec(html);
        if (!ig || !params?.[1] || !params[2]) return null;
        const pageUrl = page.url || 'https://www.bing.com/translator';
        const base = new URL(pageUrl).origin;
        const session: BingSession = {
          base,
          pageUrl,
          ig,
          key: params[1],
          token: params[2],
          cookie,
          expiresAt: Date.now() + 8 * 60_000
        };
        this.bingSession = session;
        return session;
      } catch {
        return null;
      } finally {
        this.bingSessionPromise = undefined;
      }
    })();
    if (!signal) return this.bingSessionPromise;
    signal.throwIfAborted();
    return new Promise<BingSession | null>((resolve, reject) => {
      const onAbort = () => reject(new DOMException('The operation was aborted.', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
      this.bingSessionPromise!.then(
        (res) => { signal.removeEventListener('abort', onAbort); resolve(res); },
        (err) => { signal.removeEventListener('abort', onAbort); reject(err); }
      );
    });
  }

  private async translateViaBing(text: string, signal?: AbortSignal): Promise<string | null> {
    const session = await this.getBingSession(signal);
    if (!session) throw new Error('bing_session_unavailable');
    const timeout = AbortSignal.timeout(5_000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const body = new URLSearchParams({
      fromLang: 'auto-detect',
      to: 'zh-Hans',
      text,
      token: session.token,
      key: session.key
    });
    const res = await this.fetcher(
      `${session.base}/ttranslatev3?isVertical=1&IG=${encodeURIComponent(session.ig)}&IID=translator.5028`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': BROWSER_UA,
          ...(session.cookie ? { Cookie: session.cookie } : {}),
          Origin: session.base,
          Referer: session.pageUrl
        },
        body,
        signal: combined
      }
    );
    if (!res.ok) throw new Error(`bing_http_${res.status}`);
    const parsed = await res.json() as unknown;
    if (Array.isArray(parsed)) {
      const first = parsed[0] as { translations?: Array<{ text?: string }> } | undefined;
      const out = first?.translations?.[0]?.text;
      if (typeof out === 'string' && out.trim()) return out.trim();
    }
    throw new Error('bing_invalid_payload');
  }

  private async translateViaMyMemory(text: string, signal?: AbortSignal): Promise<string | null> {
    const timeout = AbortSignal.timeout(5_000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=en|zh-CN`;
    const res = await this.fetcher(url, {
      headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
      signal: combined
    });
    if (!res.ok) return null;
    const json = await res.json() as {
      responseStatus?: number;
      responseData?: { translatedText?: string };
    };
    const out = json?.responseData?.translatedText?.trim();
    if (!out || /MYMEMORY WARNING/i.test(out) || /QUERY LENGTH LIMIT EXCEEDED/i.test(out)) {
      return null;
    }
    return out;
  }

  private async translateViaGoogle(text: string, signal?: AbortSignal): Promise<string | null> {
    const timeout = AbortSignal.timeout(5_000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&q=${encodeURIComponent(text)}`;
    const res = await this.fetcher(url, {
      headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
      signal: combined
    });
    if (!res.ok) return null;
    const json = await res.json() as unknown;
    if (!Array.isArray(json) || !Array.isArray(json[0])) return null;
    const joined = (json[0] as unknown[])
      .map((item) => (Array.isArray(item) && typeof item[0] === 'string' ? item[0] : ''))
      .join('')
      .trim();
    return joined || null;
  }
}

function splitFencedCode(text: string): Array<{ isCode: boolean; text: string }> {
  const out: Array<{ isCode: boolean; text: string }> = [];
  const re = /```[\s\S]*?```/g;
  let last = 0;
  for (const match of text.matchAll(re)) {
    const start = match.index ?? 0;
    if (start > last) out.push({ isCode: false, text: text.slice(last, start) });
    out.push({ isCode: true, text: match[0] });
    last = start + match[0].length;
  }
  if (last < text.length) out.push({ isCode: false, text: text.slice(last) });
  return out;
}

function maskInlineTokens(text: string): { masked: string; tokens: string[] } {
  const tokens: string[] = [];
  const push = (original: string) => {
    const idx = tokens.length;
    tokens.push(original);
    return `[[CDT_${idx}]]`;
  };
  // Protect inline code spans and both http/https link URLs
  const masked = text
    .replace(/`[^`\n]+`/g, (m) => push(m))
    .replace(/\]\((https?:\/\/[^)\s]+)\)/g, (_m, url) => `](${push(url)})`)
    .replace(/(?<!\()https?:\/\/[^\s)]+/g, (m) => push(m));
  return { masked, tokens };
}

function restoreInlineTokens(text: string, tokens: string[]): string {
  // Tolerate full-width brackets and stray spaces injected by EN->ZH translators
  const restored = text.replace(/[\[\【\［]\s*[\[\【\［]\s*CDT\s*_\s*(\d+)\s*[\]\】\］]\s*[\]\】\］]/gi, (full, idxStr) => {
    const idx = Number(idxStr);
    return Number.isInteger(idx) && idx >= 0 && idx < tokens.length ? tokens[idx]! : full;
  });
  // Normalize full-width markdown link delimiters produced by translators: 【文档】（https://...） -> [文档](https://...)
  return restored.replace(/[\[\【]\s*([^\]\】]+?)\s*[\]\】]\s*[（(]\s*(https?:\/\/[^)\s）]+)\s*[）)]/g, '[$1]($2)');
}

function splitLongLineSafely(line: string, maxLen: number): string[] {
  const parts: string[] = [];
  let cursor = 0;
  while (cursor < line.length) {
    if (line.length - cursor <= maxLen) {
      parts.push(line.slice(cursor));
      break;
    }
    let end = cursor + maxLen;
    // Never slice inside a [[CDT_N]] placeholder token
    const openIdx = line.lastIndexOf('[[CDT_', end);
    if (openIdx >= cursor) {
      const closeIdx = line.indexOf(']]', openIdx);
      if (closeIdx !== -1 && closeIdx + 2 > end) {
        end = openIdx > cursor ? openIdx : closeIdx + 2;
      }
    }
    // Prefer breaking at whitespace or sentence punctuation when possible
    if (end < line.length) {
      const slice = line.slice(cursor, end);
      const bp = Math.max(slice.lastIndexOf('. '), slice.lastIndexOf('! '), slice.lastIndexOf('? '), slice.lastIndexOf(' '));
      if (bp > maxLen * 0.45) {
        end = cursor + bp + 1;
      }
    }
    parts.push(line.slice(cursor, end).trimEnd());
    cursor = end;
    while (cursor < line.length && line[cursor] === ' ') cursor += 1;
  }
  return parts.filter(Boolean);
}

function chunkParagraphs(text: string, maxLen: number): Array<{ text: string; joinWith: string }> {
  const paragraphs = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const chunks: Array<{ text: string; joinWith: string }> = [];
  let buf = '';
  const flushBuf = () => {
    if (buf) {
      chunks.push({ text: buf, joinWith: '\n\n' });
      buf = '';
    }
  };
  for (const para of paragraphs) {
    if (para.length > maxLen) {
      flushBuf();
      const lines = para.split('\n');
      let lineBuf = '';
      let firstInPara = true;
      const pushLinePart = (part: string, joinWith: string) => {
        chunks.push({ text: part, joinWith: firstInPara ? '\n\n' : joinWith });
        firstInPara = false;
      };
      for (const line of lines) {
        if (line.length > maxLen) {
          if (lineBuf) {
            pushLinePart(lineBuf, '\n');
            lineBuf = '';
          }
          const pieces = splitLongLineSafely(line, maxLen);
          pieces.forEach((piece, idx) => pushLinePart(piece, idx === 0 ? '\n' : ' '));
        } else if (!lineBuf) {
          lineBuf = line;
        } else if (lineBuf.length + 1 + line.length <= maxLen) {
          lineBuf += `\n${line}`;
        } else {
          pushLinePart(lineBuf, '\n');
          lineBuf = line;
        }
      }
      if (lineBuf) pushLinePart(lineBuf, '\n');
      continue;
    }
    if (!buf) {
      buf = para;
    } else if (buf.length + 2 + para.length <= maxLen) {
      buf += `\n\n${para}`;
    } else {
      flushBuf();
      buf = para;
    }
  }
  flushBuf();
  return chunks;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const run = async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]!, idx);
    }
  };
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => run());
  await Promise.all(workers);
  return results;
}

function isAbort(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'AbortError') return true;
  return error instanceof Error && error.name === 'AbortError';
}
