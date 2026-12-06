import fs from 'node:fs/promises';
import path from 'node:path';

export type CommonGameOptions = {
  exists: boolean;
  lang: string;
  renderDistance: number;
  maxFps: number;
  fovDegrees: number;
  fullscreen: boolean;
  skipTutorial: boolean;
  rawKeysCount: number;
};

export type CommonGameOptionsPatch = Partial<
  Pick<CommonGameOptions, 'lang' | 'renderDistance' | 'maxFps' | 'fovDegrees' | 'fullscreen' | 'skipTutorial'>
>;

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function parseOptionsText(raw: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key) map.set(key, val);
  }
  return map;
}

function serializeOptionsMap(map: Map<string, string>): string {
  const lines: string[] = [];
  for (const [key, val] of map.entries()) {
    lines.push(`${key}:${val}`);
  }
  return `${lines.join('\n')}\n`;
}

function mapToCommonOptions(map: Map<string, string>, exists: boolean): CommonGameOptions {
  const lang = map.get('lang') || 'zh_cn';
  const renderDistance = clampInt(Number(map.get('renderDistance') ?? 12), 2, 32, 12);
  const maxFps = clampInt(Number(map.get('maxFps') ?? 120), 10, 260, 120);
  const rawFov = Number(map.get('fov') ?? 0);
  const fovDegrees = clampInt(Number.isFinite(rawFov) ? 70 + rawFov * 40 : 70, 30, 110, 70);
  const fullscreen = map.get('fullscreen') === 'true';
  const skipTutorial = map.get('tutorialStep') === 'none';
  return {
    exists,
    lang,
    renderDistance,
    maxFps,
    fovDegrees,
    fullscreen,
    skipTutorial,
    rawKeysCount: map.size
  };
}

export async function readGameOptions(gameDir: string): Promise<CommonGameOptions> {
  const optionsPath = path.join(gameDir, 'options.txt');
  try {
    const raw = await fs.readFile(optionsPath, 'utf8');
    return mapToCommonOptions(parseOptionsText(raw), true);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return mapToCommonOptions(new Map(), false);
    }
    throw error;
  }
}

export async function saveGameOptions(
  gameDir: string,
  patch: CommonGameOptionsPatch
): Promise<CommonGameOptions> {
  const optionsPath = path.join(gameDir, 'options.txt');
  let map = new Map<string, string>();
  try {
    const raw = await fs.readFile(optionsPath, 'utf8');
    map = parseOptionsText(raw);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  if (typeof patch.lang === 'string' && /^[a-z]{2,3}_[a-z]{2,4}$/i.test(patch.lang.trim())) {
    map.set('lang', patch.lang.trim().toLowerCase());
  }
  if (typeof patch.renderDistance === 'number' && Number.isFinite(patch.renderDistance)) {
    map.set('renderDistance', String(clampInt(patch.renderDistance, 2, 32, 12)));
  }
  if (typeof patch.maxFps === 'number' && Number.isFinite(patch.maxFps)) {
    map.set('maxFps', String(clampInt(patch.maxFps, 10, 260, 120)));
  }
  if (typeof patch.fovDegrees === 'number' && Number.isFinite(patch.fovDegrees)) {
    const clampedDeg = clampInt(patch.fovDegrees, 30, 110, 70);
    const normalized = Number(((clampedDeg - 70) / 40).toFixed(4));
    map.set('fov', String(normalized));
  }
  if (typeof patch.fullscreen === 'boolean') {
    map.set('fullscreen', patch.fullscreen ? 'true' : 'false');
  }
  if (typeof patch.skipTutorial === 'boolean') {
    map.set('tutorialStep', patch.skipTutorial ? 'none' : 'movement');
  }

  await fs.mkdir(gameDir, { recursive: true });
  await fs.writeFile(optionsPath, serializeOptionsMap(map), 'utf8');
  return mapToCommonOptions(map, true);
}

/**
 * Sets `lang:zh_cn` for newly created/adopted instances if options.txt does not exist
 * or does not yet declare a language preference.
 */
export async function ensureDefaultChineseLanguage(gameDir: string): Promise<{ applied: boolean; lang: string }> {
  const optionsPath = path.join(gameDir, 'options.txt');
  let map = new Map<string, string>();
  try {
    const raw = await fs.readFile(optionsPath, 'utf8');
    map = parseOptionsText(raw);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const existing = map.get('lang');
  if (existing && existing.trim()) {
    return { applied: false, lang: existing.trim() };
  }
  map.set('lang', 'zh_cn');
  await fs.mkdir(gameDir, { recursive: true });
  await fs.writeFile(optionsPath, serializeOptionsMap(map), 'utf8');
  return { applied: true, lang: 'zh_cn' };
}
