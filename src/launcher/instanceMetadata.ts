import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

export const defaultLauncherInstancesPath = './data/launcher-instances.json';

export const instanceMetadataSchema = z.object({
  versionId: z.string().min(1),
  displayName: z.string().default(''),
  notes: z.string().default(''),
  iconPath: z.string().default(''),
  tags: z.array(z.string()).default([]),
  lastPlayedAt: z.string().default(''),
  totalPlaytimeSeconds: z.coerce.number().int().min(0).default(0),
  favorite: z.boolean().default(false),
  autoBackupSaveOnLaunch: z.boolean().default(false),
  customJavaPath: z.string().default(''),
  customMinMemoryMb: z.coerce.number().int().min(256).max(65536).optional(),
  customMaxMemoryMb: z.coerce.number().int().min(512).max(65536).optional(),
  customJvmArgs: z.string().default(''),
  customWindowWidth: z.coerce.number().int().min(320).max(7680).optional(),
  customWindowHeight: z.coerce.number().int().min(240).max(4320).optional(),
  linkedModpackKnowledgeId: z.string().default(''),
  createdAt: z.string().default(''),
  updatedAt: z.string().default('')
});

export const instanceMetadataStoreSchema = z.object({
  instances: z.record(z.string(), instanceMetadataSchema).default({})
});

export type InstanceMetadata = z.infer<typeof instanceMetadataSchema>;
export type InstanceMetadataPatch = Partial<
  Omit<InstanceMetadata, 'versionId' | 'createdAt' | 'updatedAt' | 'customMinMemoryMb' | 'customMaxMemoryMb' | 'customWindowWidth' | 'customWindowHeight'>
> & {
  customMinMemoryMb?: number | null;
  customMaxMemoryMb?: number | null;
  customWindowWidth?: number | null;
  customWindowHeight?: number | null;
};
export type InstanceMetadataStore = z.infer<typeof instanceMetadataStoreSchema>;

export async function readInstanceMetadataStore(
  filePath = defaultLauncherInstancesPath
): Promise<InstanceMetadataStore> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return instanceMetadataStoreSchema.parse(JSON.parse(raw));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { instances: {} };
    }
    throw error;
  }
}

export async function saveInstanceMetadataStore(
  store: InstanceMetadataStore,
  filePath = defaultLauncherInstancesPath
): Promise<InstanceMetadataStore> {
  const parsed = instanceMetadataStoreSchema.parse(store);
  await fs.mkdir(path.dirname(path.resolve(filePath)), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
  return parsed;
}

export async function getInstanceMetadata(options: {
  metadataPath?: string;
  versionId: string;
}): Promise<InstanceMetadata | undefined> {
  validateInstanceVersionId(options.versionId);
  const store = await readInstanceMetadataStore(options.metadataPath);
  return store.instances[options.versionId];
}

export async function updateInstanceMetadata(options: {
  metadataPath?: string;
  versionId: string;
  patch: InstanceMetadataPatch;
  now?: () => string;
}): Promise<InstanceMetadata> {
  const versionId = validateInstanceVersionId(options.versionId);
  const now = options.now?.() ?? new Date().toISOString();
  const store = await readInstanceMetadataStore(options.metadataPath);
  const existing = store.instances[versionId];
  const base: InstanceMetadata = {
    versionId,
    displayName: versionId,
    notes: '',
    iconPath: '',
    tags: [],
    lastPlayedAt: '',
    totalPlaytimeSeconds: 0,
    favorite: false,
    autoBackupSaveOnLaunch: false,
    customJavaPath: '',
    customJvmArgs: '',
    linkedModpackKnowledgeId: '',
    createdAt: existing?.createdAt || now,
    updatedAt: now
  };
  const sanitizedPatch: Record<string, unknown> = { ...options.patch };
  for (const key of ['customMinMemoryMb', 'customMaxMemoryMb', 'customWindowWidth', 'customWindowHeight'] as const) {
    if (sanitizedPatch[key] === null) sanitizedPatch[key] = undefined;
  }
  const next = instanceMetadataSchema.parse({
    ...base,
    ...existing,
    ...sanitizedPatch,
    versionId,
    updatedAt: now
  });
  store.instances[versionId] = normalizeMemoryMetadata(next);
  await saveInstanceMetadataStore(store, options.metadataPath);
  return store.instances[versionId];
}

export async function deleteInstanceMetadata(options: {
  metadataPath?: string;
  versionId: string;
}): Promise<void> {
  const versionId = validateInstanceVersionId(options.versionId);
  const store = await readInstanceMetadataStore(options.metadataPath);
  delete store.instances[versionId];
  await saveInstanceMetadataStore(store, options.metadataPath);
}

export function validateInstanceVersionId(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error('versionId is required');
  if (trimmed.includes('\0') || trimmed.includes('/') || trimmed.includes('\\') || trimmed === '.' || trimmed === '..') {
    throw new Error('versionId must be a folder name, not a path');
  }
  return trimmed;
}

function normalizeMemoryMetadata(metadata: InstanceMetadata): InstanceMetadata {
  if (
    typeof metadata.customMinMemoryMb === 'number'
    && typeof metadata.customMaxMemoryMb === 'number'
    && metadata.customMinMemoryMb > metadata.customMaxMemoryMb
  ) {
    return {
      ...metadata,
      customMinMemoryMb: metadata.customMaxMemoryMb
    };
  }
  return metadata;
}
