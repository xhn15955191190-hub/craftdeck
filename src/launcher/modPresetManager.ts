import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
export { formatModManifestText } from './modManifestFormat.js';

const modPresetSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(60),
  enabledFiles: z.array(z.string().min(1)).max(5000),
  updatedAt: z.string()
});

const modPresetStoreSchema = z.object({
  presets: z.array(modPresetSchema).max(50).default([])
});

export type ModTogglePreset = z.infer<typeof modPresetSchema>;

const PRESETS_FILE = '.companion-mod-presets.json';

function normalizeBaseModFile(fileName: string): string {
  return fileName.trim().replace(/\.disabled$/i, '');
}

export async function listModPresets(gameDir: string): Promise<ModTogglePreset[]> {
  const filePath = path.join(gameDir, PRESETS_FILE);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return modPresetStoreSchema.parse(JSON.parse(raw)).presets;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    return [];
  }
}

export async function saveModPreset(options: {
  gameDir: string;
  name: string;
  enabledFiles: readonly string[];
}): Promise<ModTogglePreset[]> {
  const cleanName = options.name.trim().slice(0, 60);
  if (!cleanName) throw new Error('请输入模组预设名称');
  const normalized = Array.from(
    new Set(options.enabledFiles.map(normalizeBaseModFile).filter(Boolean))
  ).sort((a, b) => a.localeCompare(b));

  const existing = await listModPresets(options.gameDir);
  const now = new Date().toISOString();
  const matchIdx = existing.findIndex((p) => p.name.toLowerCase() === cleanName.toLowerCase());
  const entry: ModTogglePreset = {
    id: matchIdx >= 0 ? existing[matchIdx]!.id : `preset-${Date.now().toString(36)}`,
    name: cleanName,
    enabledFiles: normalized,
    updatedAt: now
  };
  const next = matchIdx >= 0
    ? existing.map((item, i) => (i === matchIdx ? entry : item))
    : [entry, ...existing].slice(0, 50);

  await fs.mkdir(options.gameDir, { recursive: true });
  await fs.writeFile(
    path.join(options.gameDir, PRESETS_FILE),
    `${JSON.stringify({ presets: next }, null, 2)}\n`,
    'utf8'
  );
  return next;
}

export async function deleteModPreset(options: {
  gameDir: string;
  presetId: string;
}): Promise<ModTogglePreset[]> {
  const existing = await listModPresets(options.gameDir);
  const next = existing.filter((p) => p.id !== options.presetId);
  await fs.mkdir(options.gameDir, { recursive: true });
  await fs.writeFile(
    path.join(options.gameDir, PRESETS_FILE),
    `${JSON.stringify({ presets: next }, null, 2)}\n`,
    'utf8'
  );
  return next;
}
