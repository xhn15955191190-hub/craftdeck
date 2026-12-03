/**
 * MC百科 (mcmod.cn) + curated Chinese name / search index.
 *
 * Uses the HMCL-published mod_data.txt / modpack_data.txt line format
 * (curseforge;mcmod;modids;name;subname;abbr) plus curated entries for shaders & resourcepacks.
 */
import { CHINESE_SEARCH_KEYWORDS } from './mcmodCatalogFixtures.js';

export type McmodKind = 'mod' | 'modpack' | 'shader' | 'resourcepack';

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
  shaders?: McmodCatalogEntry[];
  resourcepacks?: McmodCatalogEntry[];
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
  return { mods: [], modpacks: [], shaders: [], resourcepacks: [] };
}

export function mergeMcmodCatalog(base: McmodCatalog, extra: McmodCatalog): McmodCatalog {
  return {
    mods: [...base.mods, ...extra.mods],
    modpacks: [...base.modpacks, ...extra.modpacks],
    shaders: [...(base.shaders ?? []), ...(extra.shaders ?? [])],
    resourcepacks: [...(base.resourcepacks ?? []), ...(extra.resourcepacks ?? [])]
  };
}

function poolForKind(catalog: McmodCatalog, kind: McmodKind | 'all'): McmodCatalogEntry[] {
  if (kind === 'mod') return catalog.mods;
  if (kind === 'modpack') return catalog.modpacks;
  if (kind === 'shader') return catalog.shaders ?? [];
  if (kind === 'resourcepack') return catalog.resourcepacks ?? [];
  return [...catalog.mods, ...catalog.modpacks, ...(catalog.shaders ?? []), ...(catalog.resourcepacks ?? [])];
}

function normalizeNeedle(value: string): string {
  return value.replace(/[^a-z0-9\u3400-\u9fff]+/gi, '').toLowerCase();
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
  const pools = poolForKind(catalog, kind);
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
  // Fallback / augment with general Chinese topic keywords (covers shaders, resourcepacks, themes)
  for (const [zh, enTerms] of Object.entries(CHINESE_SEARCH_KEYWORDS)) {
    if (trimmed === zh || trimmed.includes(zh)) {
      for (const term of enTerms) push(term);
    }
  }
  return queries.length ? queries : [trimmed];
}

export function lookupMcmodByCurseForge(catalog: McmodCatalog, curseforgeIdOrSlug: string, kind: McmodKind | 'all' = 'all'): McmodCatalogEntry | undefined {
  const needle = curseforgeIdOrSlug.trim().toLowerCase();
  if (!needle) return undefined;
  const pools = poolForKind(catalog, kind);
  return pools.find(entry => entry.curseforge.toLowerCase() === needle);
}

/** Multi-key lookup for CurseForge, Modrinth, and locally installed mods/shaders/resourcepacks. */
export function lookupMcmodProject(
  catalog: McmodCatalog,
  project: { id?: string; slug?: string; title?: string; modIds?: string[]; kind?: string }
): McmodCatalogEntry | undefined {
  const kind: McmodKind | 'all' =
    project.kind === 'mod' || project.kind === 'modpack' || project.kind === 'shader' || project.kind === 'resourcepack'
      ? project.kind
      : 'all';
  const pools = poolForKind(catalog, kind);
  if (!pools.length) return undefined;

  const idLower = (project.id ?? '').trim().toLowerCase();
  const slugLower = (project.slug ?? '').trim().toLowerCase();
  const slugNorm = normalizeNeedle(slugLower);
  const titleNorm = normalizeNeedle(project.title ?? '');
  const candidateModIds = (project.modIds ?? []).map((m) => m.trim().toLowerCase()).filter(Boolean);
  const candidateModIdNorms = candidateModIds.map(normalizeNeedle).filter((n) => n.length >= 2);

  // 1. Exact curseforge id/slug or modId match
  for (const entry of pools) {
    const cf = entry.curseforge.toLowerCase();
    if (cf && (cf === idLower || cf === slugLower || candidateModIds.includes(cf))) return entry;
    if (slugLower && entry.modIds.some((m) => m.toLowerCase() === slugLower)) return entry;
    if (candidateModIds.length && entry.modIds.some((m) => candidateModIds.includes(m.toLowerCase()))) return entry;
  }
  // 2. Normalized slug, modId, or exact normalized English title/subname match
  if (titleNorm.length >= 2 || slugNorm.length >= 2 || candidateModIdNorms.length > 0) {
    for (const entry of pools) {
      const subNorm = normalizeNeedle(entry.subname);
      const cfNorm = normalizeNeedle(entry.curseforge);
      const entryModNorms = entry.modIds.map(normalizeNeedle).filter(Boolean);
      if (subNorm && subNorm.length >= 3 && (subNorm === titleNorm || subNorm === slugNorm)) return entry;
      if (cfNorm && cfNorm.length >= 3 && (cfNorm === titleNorm || cfNorm === slugNorm || candidateModIdNorms.includes(cfNorm))) return entry;
      if (slugNorm.length >= 2 && entryModNorms.includes(slugNorm)) return entry;
      if (titleNorm.length >= 2 && entryModNorms.includes(titleNorm)) return entry;
      if (candidateModIdNorms.some((n) => entryModNorms.includes(n))) return entry;
    }
  }
  return undefined;
}

export function displayMcmodTitle(entry: McmodCatalogEntry): string {
  const parts: string[] = [];
  if (entry.abbr) parts.push(`[${entry.abbr}]`);
  parts.push(entry.name || entry.subname);
  if (entry.subname && entry.name && entry.subname !== entry.name && containsChinese(entry.name)) {
    // Keep clean Chinese title; UI displays original English title beside it
    return parts.join(' ').trim();
  }
  return parts.join(' ').trim();
}
