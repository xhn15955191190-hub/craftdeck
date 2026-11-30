/**
 * MC百科 (mcmod.cn) Chinese name / search index.
 *
 * Uses the HMCL-published mod_data.txt / modpack_data.txt line format
 * (curseforge;mcmod;modids;name;subname;abbr), which HMCL attributes to
 * mcmod.cn. This is a read-only local catalog — not live HTML scraping.
 * Runtime may load a cached copy of those public assets; failures surface
 * clear Chinese errors to the UI.
 */
export type McmodKind = 'mod' | 'modpack';

export type McmodCatalogEntry = {
  curseforge: string;
  mcmod: string;
  modIds: string[];
  name: string;
  subname: string;
  abbr: string;
  kind: McmodKind;
};

export type McmodCatalog = {
  mods: McmodCatalogEntry[];
  modpacks: McmodCatalogEntry[];
};

const CHINESE_RE = /[\u3400-\u9fff]/;

export function containsChinese(value: string): boolean {
  return CHINESE_RE.test(value);
}

export function mcmodPageUrl(entry: McmodCatalogEntry): string {
  if (!entry.mcmod) return 'https://www.mcmod.cn/';
  return entry.kind === 'modpack'
    ? `https://www.mcmod.cn/modpack/${encodeURIComponent(entry.mcmod)}.html`
    : `https://www.mcmod.cn/class/${encodeURIComponent(entry.mcmod)}.html`;
}

export function parseMcmodCatalogLines(text: string, kind: McmodKind): McmodCatalogEntry[] {
  const out: McmodCatalogEntry[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const items = line.split(';');
    if (items.length !== 6) continue;
    const [curseforge, mcmod, modIdsRaw, name, subname, abbr] = items as [string, string, string, string, string, string];
    out.push({
      curseforge: curseforge.trim(),
      mcmod: mcmod.trim(),
      modIds: modIdsRaw.split(',').map(part => part.trim()).filter(Boolean),
      name: name.trim(),
      subname: subname.trim(),
      abbr: abbr.trim(),
      kind
    });
  }
  return out;
}

export function emptyMcmodCatalog(): McmodCatalog {
  return { mods: [], modpacks: [] };
}

export function mergeMcmodCatalog(base: McmodCatalog, extra: McmodCatalog): McmodCatalog {
  return { mods: [...base.mods, ...extra.mods], modpacks: [...base.modpacks, ...extra.modpacks] };
}

function normalizeNeedle(value: string): string {
  return value.replace(/\s+/g, '').toLowerCase();
}

function scoreMatch(query: string, candidate: string): number {
  const q = normalizeNeedle(query);
  const c = normalizeNeedle(candidate);
  if (!q || !c) return 0;
  if (c === q) return 100;
  if (c.includes(q)) return 80;
  if (q.includes(c) && c.length >= 2) return 60;
  let prefix = 0;
  while (prefix < q.length && prefix < c.length && q[prefix] === c[prefix]) prefix += 1;
  return prefix >= Math.max(1, q.length - 3) ? 40 + prefix : 0;
}

export function searchMcmodCatalog(catalog: McmodCatalog, query: string, kind: McmodKind | 'all' = 'all', limit = 8): McmodCatalogEntry[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const pools = kind === 'mod' ? catalog.mods
    : kind === 'modpack' ? catalog.modpacks
    : [...catalog.mods, ...catalog.modpacks];
  const scored: Array<{ score: number; entry: McmodCatalogEntry }> = [];
  for (const entry of pools) {
    const score = Math.max(
      scoreMatch(trimmed, entry.name),
      scoreMatch(trimmed, entry.subname),
      scoreMatch(trimmed, entry.abbr),
      scoreMatch(trimmed, entry.curseforge),
      ...entry.modIds.map(id => scoreMatch(trimmed, id))
    );
    if (score > 0) scored.push({ score, entry });
  }
  scored.sort((a, b) => b.score - a.score);
  const seen = new Set<string>();
  const out: McmodCatalogEntry[] = [];
  for (const item of scored) {
    const key = `${item.entry.kind}:${item.entry.mcmod || item.entry.curseforge || item.entry.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item.entry);
    if (out.length >= limit) break;
  }
  return out;
}

/** Map a (possibly Chinese) user query onto English/Latin search filters for Modrinth/CurseForge. */
export function resolveMcmodSearchQueries(catalog: McmodCatalog, query: string, kind: McmodKind | 'all' = 'all'): string[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  if (!containsChinese(trimmed)) return [trimmed];
  const hits = searchMcmodCatalog(catalog, trimmed, kind, 5);
  const queries: string[] = [];
  const push = (value: string) => {
    const next = value.trim();
    if (!next) return;
    if (queries.some(existing => existing.toLowerCase() === next.toLowerCase())) return;
    queries.push(next);
  };
  for (const hit of hits) {
    push(hit.subname || hit.name);
    if (hit.abbr) push(hit.abbr);
  }
  return queries.length ? queries : [trimmed];
}

export function lookupMcmodByCurseForge(catalog: McmodCatalog, curseforgeIdOrSlug: string, kind: McmodKind | 'all' = 'all'): McmodCatalogEntry | undefined {
  const needle = curseforgeIdOrSlug.trim().toLowerCase();
  if (!needle) return undefined;
  const pools = kind === 'mod' ? catalog.mods
    : kind === 'modpack' ? catalog.modpacks
    : [...catalog.mods, ...catalog.modpacks];
  return pools.find(entry => entry.curseforge.toLowerCase() === needle);
}

export function displayMcmodTitle(entry: McmodCatalogEntry): string {
  const parts: string[] = [];
  if (entry.abbr) parts.push(`[${entry.abbr}]`);
  parts.push(entry.name || entry.subname);
  if (entry.subname && entry.name && entry.subname !== entry.name) parts.push(`(${entry.subname})`);
  return parts.join(' ').trim();
}
