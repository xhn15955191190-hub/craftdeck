import { ZipReader, type FileEntry } from '@zip.js/zip.js/index-native.js';
import { readBoundedArchiveEntry } from '../localization/boundedArchiveEntryReader.js';
import { NodeRandomAccessReader } from '../localization/nodeRandomAccessReader.js';

// Real identity of a mod, read from the jar itself instead of guessed from the
// file name. Every field is optional: plenty of jars in the wild ship partial
// metadata, and a missing field must never break listing an instance's mods.
export interface ModJarModEntry {
  modId: string;
  displayName?: string;
  version?: string;
  authors?: string;
  description?: string;
}

export type ModLoaderHint = 'forge' | 'neoforge' | 'fabric' | 'quilt' | 'unknown';

export interface ModJarMetadata {
  loaderHint: ModLoaderHint;
  mods: ModJarModEntry[];
}

const MAX_METADATA_BYTES = 256 * 1024;
const MAX_ENTRIES = 50000;
const READ_BUDGET_BYTES = 32 * 1024 * 1024;

class BoundedReader extends NodeRandomAccessReader {
  private usedBytes = 0;
  override async readUint8Array(offset: number, length: number): Promise<Uint8Array> {
    if (length > 8 * 1024 * 1024 || this.usedBytes + length > READ_BUDGET_BYTES) {
      throw new Error('mod jar metadata read exceeds budget');
    }
    this.usedBytes += length;
    return super.readUint8Array(offset, length);
  }
}

/**
 * Reads the identity metadata of a mod jar. Returns undefined when the jar has
 * no usable metadata or cannot be read as a zip at all; callers fall back to
 * file-name guesses. Never throws for malformed jars.
 */
export async function readModJarMetadata(filePath: string): Promise<ModJarMetadata | undefined> {
  const reader = new BoundedReader(filePath);
  const signal = AbortSignal.timeout(10000);
  const zip = new ZipReader(reader, { useWebWorkers: false, checkSignature: true, checkOverlappingEntry: true, signal });
  try {
    await reader.init();
    let forgeToml: FileEntry | undefined;
    let neoforgeToml: FileEntry | undefined;
    let fabricJson: FileEntry | undefined;
    let quiltJson: FileEntry | undefined;
    let manifest: FileEntry | undefined;
    let count = 0;
    for await (const entry of zip.getEntriesGenerator()) {
      if (++count > MAX_ENTRIES) return undefined;
      if (entry.directory) continue;
      switch (entry.filename) {
        case 'META-INF/mods.toml': forgeToml ??= entry as FileEntry; break;
        case 'META-INF/neoforge.mods.toml': neoforgeToml ??= entry as FileEntry; break;
        case 'fabric.mod.json': fabricJson ??= entry as FileEntry; break;
        case 'quilt.mod.json': quiltJson ??= entry as FileEntry; break;
        case 'META-INF/MANIFEST.MF': manifest ??= entry as FileEntry; break;
      }
    }
    if (neoforgeToml) {
      const mods = parseModsToml((await readBoundedArchiveEntry(neoforgeToml, { maxBytes: MAX_METADATA_BYTES, signal, utf8Mode: 'replace' })).text);
      if (mods.length) return { loaderHint: 'neoforge', mods };
    }
    if (forgeToml) {
      const mods = parseModsToml((await readBoundedArchiveEntry(forgeToml, { maxBytes: MAX_METADATA_BYTES, signal, utf8Mode: 'replace' })).text);
      if (mods.length) return { loaderHint: 'forge', mods };
    }
    if (fabricJson) {
      const mods = parseFabricModJson((await readBoundedArchiveEntry(fabricJson, { maxBytes: MAX_METADATA_BYTES, signal })).text);
      if (mods.length) return { loaderHint: 'fabric', mods };
    }
    if (quiltJson) {
      const mods = parseQuiltModJson((await readBoundedArchiveEntry(quiltJson, { maxBytes: MAX_METADATA_BYTES, signal })).text);
      if (mods.length) return { loaderHint: 'quilt', mods };
    }
    if (manifest) {
      const mods = parseManifest((await readBoundedArchiveEntry(manifest, { maxBytes: MAX_METADATA_BYTES, signal, utf8Mode: 'replace' })).text);
      if (mods.length) return { loaderHint: 'unknown', mods };
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    await zip.close().catch(() => {});
    await reader.close().catch(() => {});
  }
}

function clean(value: unknown, max = 500): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim().replace(/\s+/g, ' ');
  return text ? text.slice(0, max) : undefined;
}

function parseFabricModJson(text: string): ModJarModEntry[] {
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    if (!value || typeof value !== 'object') return [];
    const modId = clean(value.id, 200);
    if (!modId) return [];
    const authors = Array.isArray(value.authors)
      ? value.authors.map(author => typeof author === 'string' ? author : clean((author as Record<string, unknown>)?.name, 200)).filter(Boolean).join(', ')
      : clean(value.authors, 300);
    return [{
      modId,
      displayName: clean(value.name, 300),
      version: clean(value.version, 200),
      authors: authors || undefined,
      description: clean(value.description, 500)
    }];
  } catch { return []; }
}

function parseQuiltModJson(text: string): ModJarModEntry[] {
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    const loader = value?.quilt_loader as Record<string, unknown> | undefined;
    if (!loader || typeof loader !== 'object') return [];
    const modId = clean(loader.id, 200);
    if (!modId) return [];
    const metadata = (loader.metadata ?? {}) as Record<string, unknown>;
    const contributors = metadata.contributors as Record<string, unknown> | undefined;
    const authors = contributors && typeof contributors === 'object' ? Object.keys(contributors).join(', ') : undefined;
    return [{
      modId,
      displayName: clean(metadata.name, 300),
      version: clean(loader.version, 200),
      authors: authors || undefined,
      description: clean(metadata.description, 500)
    }];
  } catch { return []; }
}

function parseManifest(text: string): ModJarModEntry[] {
  const fields = new Map<string, string>();
  let lastKey: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith(' ') && lastKey) {
      fields.set(lastKey, (fields.get(lastKey) ?? '') + line.slice(1));
      continue;
    }
    const index = line.indexOf(':');
    if (index <= 0) { lastKey = undefined; continue; }
    lastKey = line.slice(0, index).trim();
    fields.set(lastKey, line.slice(index + 1).trim());
  }
  const title = clean(fields.get('Implementation-Title') ?? fields.get('Specification-Title'), 300);
  if (!title) return [];
  return [{ modId: title, displayName: title, version: clean(fields.get('Implementation-Version') ?? fields.get('Specification-Version'), 200) }];
}

// --- Minimal TOML reader -------------------------------------------------
// Covers the shape mods.toml actually uses: top-level scalars, [table] and
// [[array-table]] sections, basic/literal strings (including multiline),
// numbers, booleans, dates and simple arrays. It is deliberately tolerant:
// a line it cannot understand is skipped rather than failing the whole file,
// because a partially read mods.toml still identifies the mod.

type TomlValue = string | number | boolean | TomlValue[] | { [key: string]: TomlValue };
type TomlTable = { [key: string]: TomlValue };

export function parseModsToml(text: string): ModJarModEntry[] {
  const root = parseToml(text);
  const mods = root['mods'];
  if (!Array.isArray(mods)) return [];
  const entries: ModJarModEntry[] = [];
  for (const item of mods) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const table = item as TomlTable;
    const modId = clean(table['modId'], 200);
    if (!modId) continue;
    entries.push({
      modId,
      displayName: clean(table['displayName'], 300),
      version: tomlString(table['version']),
      authors: tomlString(table['authors']),
      description: clean(table['description'], 500)
    });
  }
  return entries;
}

function tomlString(value: TomlValue | undefined): string | undefined {
  if (typeof value === 'string') return clean(value, 300);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return clean(value.map(item => typeof item === 'string' ? item : '').filter(Boolean).join(', '), 300);
  return undefined;
}

/**
 * Prototype-pollution hardening (review round 3, R3-1): mod metadata is
 * untrusted file content. Tables are null-prototype objects so a
 * `[__proto__]` section can never resolve to Object.prototype, and
 * dangerous keys are dropped outright as defense in depth.
 */
const FORBIDDEN_TOML_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
function newTomlTable(): TomlTable {
  return Object.create(null) as TomlTable;
}

function parseToml(text: string): TomlTable {
  const root: TomlTable = newTomlTable();
  let current: TomlTable = root;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[[') && line.includes(']]')) {
      const name = line.slice(2, line.indexOf(']]')).trim();
      if (FORBIDDEN_TOML_KEYS.has(name)) { current = newTomlTable(); continue; }
      const array = Array.isArray(root[name]) ? root[name] as TomlValue[] : [];
      const table: TomlTable = newTomlTable();
      array.push(table);
      root[name] = array;
      current = table;
      continue;
    }
    if (line.startsWith('[') && line.includes(']')) {
      const name = line.slice(1, line.indexOf(']')).trim();
      if (FORBIDDEN_TOML_KEYS.has(name)) { current = newTomlTable(); continue; }
      const existing = Object.hasOwn(root, name) ? root[name] : undefined;
      const table: TomlTable = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing as TomlTable : newTomlTable();
      root[name] = table;
      current = table;
      continue;
    }
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^["']|["']$/g, '');
    if (FORBIDDEN_TOML_KEYS.has(key)) continue;
    let raw = line.slice(eq + 1).trim();
    // Multiline basic/literal strings may span several physical lines. Their
    // content is taken verbatim: comment stripping must not run inside them.
    if (raw.startsWith('"""') || raw.startsWith("'''")) {
      const quote = raw.slice(0, 3);
      const complete = (value: string) => value.length > 3 && value.slice(3).includes(quote);
      while (!complete(raw) && i + 1 < lines.length) { i++; raw += '\n' + lines[i]; }
      const value = parseTomlValue(raw);
      if (value !== undefined) current[key] = value;
      continue;
    }
    const value = parseTomlValue(stripComment(raw).trim());
    if (value !== undefined) current[key] = value;
  }
  return root;
}

function stripComment(raw: string): string {
  let inBasic = false; let inLiteral = false;
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i]!;
    if (inBasic && char === '\\') { i++; continue; }
    if (char === '"' && !inLiteral) inBasic = !inBasic;
    else if (char === "'" && !inBasic) inLiteral = !inLiteral;
    else if (char === '#' && !inBasic && !inLiteral) return raw.slice(0, i);
  }
  return raw;
}

function parseTomlValue(raw: string): TomlValue | undefined {
  if (!raw) return undefined;
  if (raw.startsWith('"""') && raw.endsWith('"""') && raw.length >= 6) return unescapeBasic(raw.slice(3, -3).replace(/^\n/, ''));
  if (raw.startsWith("'''") && raw.endsWith("'''") && raw.length >= 6) return raw.slice(3, -3).replace(/^\n/, '');
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) return unescapeBasic(raw.slice(1, -1));
  if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) return raw.slice(1, -1);
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw.startsWith('[') && raw.endsWith(']')) {
    const inner = raw.slice(1, -1).trim();
    if (!inner) return [];
    return splitTomlArray(inner).map(part => parseTomlValue(part)).filter((value): value is TomlValue => value !== undefined);
  }
  const number = Number(raw.replace(/_/g, ''));
  if (!Number.isNaN(number) && /^[-+]?[\d_][\d_.eE:+-]*$/.test(raw)) return number;
  // Dates and anything unrecognized are kept as raw strings; identity fields
  // only rely on strings/numbers, so this is a safe degradation.
  return raw;
}

function splitTomlArray(inner: string): string[] {
  const parts: string[] = [];
  let depth = 0; let inBasic = false; let inLiteral = false; let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const char = inner[i]!;
    if (inBasic && char === '\\') { i++; continue; }
    if (char === '"' && !inLiteral) inBasic = !inBasic;
    else if (char === "'" && !inBasic) inLiteral = !inLiteral;
    else if (!inBasic && !inLiteral && char === '[') depth++;
    else if (!inBasic && !inLiteral && char === ']') depth--;
    else if (!inBasic && !inLiteral && char === ',' && depth === 0) { parts.push(inner.slice(start, i).trim()); start = i + 1; }
  }
  const tail = inner.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function unescapeBasic(value: string): string {
  return value.replace(/\\(u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|.)/g, (_match, escaped: string) => {
    if (escaped.startsWith('u') || escaped.startsWith('U')) {
      try { return String.fromCodePoint(parseInt(escaped.slice(1), 16)); } catch { return ''; }
    }
    switch (escaped) {
      case 'n': return '\n';
      case 't': return '\t';
      case 'r': return '\r';
      case '"': return '"';
      case '\\': return '\\';
      default: return escaped;
    }
  });
}
