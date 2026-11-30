import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { launcherSettingsSchema, type LauncherSettings } from './launcherSchemas.js';
import {
  readLauncherSettings,
  saveLauncherSettings
} from './launcherSettings.js';
import {
  readInstanceMetadataStore,
  updateInstanceMetadata,
  validateInstanceVersionId,
  type InstanceMetadataPatch
} from './instanceMetadata.js';
import { validatePackFileName } from './resourcePackManager.js';

export const defaultLaunchProfilesPath = './data/launch-profiles.json';

const safeIdPattern = /^[A-Za-z0-9_-]+$/;
const drivePathPattern = /^[A-Za-z]:/;

export const launchProfileSchema = z.object({
  id: z.string().min(1).max(80).regex(safeIdPattern),
  name: z.string().min(1).max(120),
  versionId: z.string().min(1).max(260),
  javaPath: z.string().max(1000).default(''),
  minMemoryMb: z.coerce.number().int().min(256).max(65536).optional(),
  maxMemoryMb: z.coerce.number().int().min(512).max(65536).optional(),
  extraJvmArgs: z.string().max(2000).default(''),
  windowWidth: z.coerce.number().int().min(320).max(7680).optional(),
  windowHeight: z.coerce.number().int().min(240).max(4320).optional(),
  resourcePacks: z.array(z.string().min(1).max(260)).default([]),
  shaderPack: z.string().max(260).default(''),
  notes: z.string().max(2000).default(''),
  isDefault: z.boolean().default(false),
  createdAt: z.string().default(''),
  updatedAt: z.string().default('')
});

export const launchProfileInputSchema = launchProfileSchema.omit({
  isDefault: true,
  createdAt: true,
  updatedAt: true
}).extend({
  // Zod 4 applies nested defaults even under partial/optional. Request fields
  // must stay absent when omitted, so patches cannot reset stored settings.
  javaPath: launchProfileSchema.shape.javaPath.removeDefault(),
  extraJvmArgs: launchProfileSchema.shape.extraJvmArgs.removeDefault(),
  resourcePacks: launchProfileSchema.shape.resourcePacks.removeDefault(),
  shaderPack: launchProfileSchema.shape.shaderPack.removeDefault(),
  notes: launchProfileSchema.shape.notes.removeDefault()
}).partial({
  javaPath: true,
  minMemoryMb: true,
  maxMemoryMb: true,
  extraJvmArgs: true,
  windowWidth: true,
  windowHeight: true,
  resourcePacks: true,
  shaderPack: true,
  notes: true
});

export const launchProfilePatchSchema = launchProfileInputSchema.omit({ id: true }).partial();

export const launchProfileStoreSchema = z.object({
  profiles: z.array(launchProfileSchema).default([]),
  defaultProfileId: z.string().default('')
});

export type LaunchProfile = z.infer<typeof launchProfileSchema>;
export type LaunchProfileInput = z.infer<typeof launchProfileInputSchema>;
export type LaunchProfilePatch = z.infer<typeof launchProfilePatchSchema>;
export type LaunchProfileStore = z.infer<typeof launchProfileStoreSchema>;

export async function readLaunchProfileStore(
  filePath = defaultLaunchProfilesPath
): Promise<LaunchProfileStore> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return normalizeStore(launchProfileStoreSchema.parse(JSON.parse(raw)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { profiles: [], defaultProfileId: '' };
    }
    throw error;
  }
}

export async function listProfiles(filePath = defaultLaunchProfilesPath): Promise<LaunchProfile[]> {
  return (await readLaunchProfileStore(filePath)).profiles;
}

export async function createProfile(
  filePath: string,
  input: LaunchProfileInput,
  options: { now?: () => string } = {}
): Promise<LaunchProfile> {
  const now = options.now?.() ?? new Date().toISOString();
  const store = await readLaunchProfileStore(filePath);
  const parsed = normalizeProfile({
    ...input,
    id: validateLaunchProfileId(input.id),
    versionId: validateLaunchProfileVersionId(input.versionId),
    createdAt: now,
    updatedAt: now
  });
  if (store.profiles.some((profile) => profile.id === parsed.id)) {
    throw new Error(`launch profile already exists: ${parsed.id}`);
  }
  store.profiles.push(parsed);
  if (!store.defaultProfileId) {
    store.defaultProfileId = parsed.id;
  }
  await saveLaunchProfileStore(filePath, store);
  return (await readLaunchProfileStore(filePath)).profiles.find((profile) => profile.id === parsed.id)!;
}

export async function updateProfile(
  filePath: string,
  profileId: string,
  patch: LaunchProfilePatch,
  options: { now?: () => string } = {}
): Promise<LaunchProfile> {
  const id = validateLaunchProfileId(profileId);
  const store = await readLaunchProfileStore(filePath);
  const index = store.profiles.findIndex((profile) => profile.id === id);
  if (index < 0) throw new Error(`launch profile not found: ${id}`);
  const now = options.now?.() ?? new Date().toISOString();
  const next = normalizeProfile({
    ...store.profiles[index],
    ...patch,
    id,
    versionId: patch.versionId ? validateLaunchProfileVersionId(patch.versionId) : store.profiles[index].versionId,
    updatedAt: now
  });
  store.profiles[index] = next;
  await saveLaunchProfileStore(filePath, store);
  return next;
}

export async function duplicateProfile(
  filePath: string,
  sourceId: string,
  input: { id?: string; name?: string; now?: () => string } = {}
): Promise<LaunchProfile> {
  const sourceProfileId = validateLaunchProfileId(sourceId);
  const store = await readLaunchProfileStore(filePath);
  const source = store.profiles.find((profile) => profile.id === sourceProfileId);
  if (!source) throw new Error(`launch profile not found: ${sourceProfileId}`);
  const id = validateLaunchProfileId(input.id ?? `${source.id}-copy`);
  const name = input.name ?? `${source.name} Copy`;
  return createProfile(filePath, {
    ...source,
    id,
    name
  }, { now: input.now });
}

export async function deleteProfile(
  filePath: string,
  profileId: string,
  options: { confirm: boolean } = { confirm: false }
): Promise<LaunchProfileStore> {
  if (!options.confirm) throw new Error('delete launch profile requires confirmation');
  const id = validateLaunchProfileId(profileId);
  const store = await readLaunchProfileStore(filePath);
  store.profiles = store.profiles.filter((profile) => profile.id !== id);
  if (store.defaultProfileId === id) {
    store.defaultProfileId = store.profiles[0]?.id ?? '';
  }
  return saveLaunchProfileStore(filePath, store);
}

export async function setDefaultProfile(filePath: string, profileId: string): Promise<LaunchProfileStore> {
  const id = validateLaunchProfileId(profileId);
  const store = await readLaunchProfileStore(filePath);
  if (!store.profiles.some((profile) => profile.id === id)) {
    throw new Error(`launch profile not found: ${id}`);
  }
  store.defaultProfileId = id;
  return saveLaunchProfileStore(filePath, store);
}

export async function createProfileFromInstance(options: {
  profilePath: string;
  launcherSettingsPath: string;
  metadataPath: string;
  id: string;
  name: string;
  versionId?: string;
  notes?: string;
  now?: () => string;
}): Promise<LaunchProfile> {
  const settings = await readLauncherSettings(options.launcherSettingsPath);
  const versionId = validateLaunchProfileVersionId(options.versionId || settings.selectedVersionId);
  const metadataStore = await readInstanceMetadataStore(options.metadataPath);
  const metadata = metadataStore.instances[versionId];
  return createProfile(options.profilePath, {
    id: options.id,
    name: options.name,
    versionId,
    javaPath: metadata?.customJavaPath || settings.javaPath,
    minMemoryMb: metadata?.customMinMemoryMb ?? settings.minMemoryMb,
    maxMemoryMb: metadata?.customMaxMemoryMb ?? settings.maxMemoryMb,
    extraJvmArgs: metadata?.customJvmArgs || settings.extraJvmArgs,
    windowWidth: metadata?.customWindowWidth ?? settings.gameWindowWidth,
    windowHeight: metadata?.customWindowHeight ?? settings.gameWindowHeight,
    resourcePacks: [],
    shaderPack: '',
    notes: options.notes ?? metadata?.notes ?? ''
  }, { now: options.now });
}

export async function applyProfileToInstance(options: {
  profilePath: string;
  launcherSettingsPath: string;
  metadataPath: string;
  profileId: string;
}): Promise<{
  profile: LaunchProfile;
  settings: LauncherSettings;
  metadataPatch: InstanceMetadataPatch;
}> {
  const profileId = validateLaunchProfileId(options.profileId);
  const store = await readLaunchProfileStore(options.profilePath);
  const profile = store.profiles.find((item) => item.id === profileId);
  if (!profile) throw new Error(`launch profile not found: ${profileId}`);
  const currentSettings = await readLauncherSettings(options.launcherSettingsPath);
  const settings = applyProfileToSettings(currentSettings, profile);
  const savedSettings = await saveLauncherSettings(settings, options.launcherSettingsPath);
  const metadataPatch = profileToInstanceMetadataPatch(profile);
  await updateInstanceMetadata({
    metadataPath: options.metadataPath,
    versionId: profile.versionId,
    patch: metadataPatch
  });
  return { profile, settings: savedSettings, metadataPatch };
}

export function applyProfileToSettings(settings: LauncherSettings, profile: LaunchProfile): LauncherSettings {
  let minMemoryMb = profile.minMemoryMb ?? settings.minMemoryMb;
  let maxMemoryMb = profile.maxMemoryMb ?? settings.maxMemoryMb;
  if (minMemoryMb > maxMemoryMb) {
    if (profile.minMemoryMb !== undefined && profile.maxMemoryMb === undefined) {
      maxMemoryMb = minMemoryMb;
    } else {
      minMemoryMb = maxMemoryMb;
    }
  }
  return launcherSettingsSchema.parse({
    ...settings,
    selectedVersionId: profile.versionId,
    javaPath: profile.javaPath || settings.javaPath,
    minMemoryMb,
    maxMemoryMb,
    extraJvmArgs: profile.extraJvmArgs,
    gameWindowWidth: profile.windowWidth ?? settings.gameWindowWidth,
    gameWindowHeight: profile.windowHeight ?? settings.gameWindowHeight
  });
}

export function profileToInstanceMetadataPatch(profile: LaunchProfile): InstanceMetadataPatch {
  return {
    customJavaPath: profile.javaPath,
    customMinMemoryMb: profile.minMemoryMb,
    customMaxMemoryMb: profile.maxMemoryMb,
    customJvmArgs: profile.extraJvmArgs,
    customWindowWidth: profile.windowWidth,
    customWindowHeight: profile.windowHeight,
    notes: profile.notes
  };
}

export function validateLaunchProfileId(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || !safeIdPattern.test(trimmed)) {
    throw new Error('launch profile id must contain only letters, numbers, underscores or dashes');
  }
  return trimmed;
}

export function validateLaunchProfileVersionId(value: string): string {
  const versionId = validateInstanceVersionId(value);
  if (isDriveOrAbsolutePath(versionId)) {
    throw new Error('versionId must be a folder name, not a drive or absolute path');
  }
  return versionId;
}

async function saveLaunchProfileStore(
  filePath: string,
  store: LaunchProfileStore
): Promise<LaunchProfileStore> {
  const parsed = normalizeStore(launchProfileStoreSchema.parse(store));
  await fs.mkdir(path.dirname(path.resolve(filePath)), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
  return parsed;
}

function normalizeStore(store: LaunchProfileStore): LaunchProfileStore {
  const normalizedProfiles = store.profiles.map(normalizeProfile);
  const defaultProfileId = store.defaultProfileId && normalizedProfiles.some((profile) => profile.id === store.defaultProfileId)
    ? store.defaultProfileId
    : normalizedProfiles[0]?.id ?? '';
  return {
    profiles: normalizedProfiles.map((profile) => ({
      ...profile,
      isDefault: Boolean(defaultProfileId && profile.id === defaultProfileId)
    })),
    defaultProfileId
  };
}

function normalizeProfile(input: unknown): LaunchProfile {
  const parsed = launchProfileSchema.parse(input);
  const versionId = validateLaunchProfileVersionId(parsed.versionId);
  const resourcePacks = parsed.resourcePacks.map(validateProfilePackFileName);
  const shaderPack = parsed.shaderPack ? validateProfilePackFileName(parsed.shaderPack) : '';
  if (
    typeof parsed.minMemoryMb === 'number'
    && typeof parsed.maxMemoryMb === 'number'
    && parsed.minMemoryMb > parsed.maxMemoryMb
  ) {
    return {
      ...parsed,
      versionId,
      minMemoryMb: parsed.maxMemoryMb,
      resourcePacks,
      shaderPack
    };
  }
  return {
    ...parsed,
    versionId,
    resourcePacks,
    shaderPack
  };
}

function validateProfilePackFileName(value: string): string {
  const fileName = validatePackFileName(value);
  if (isDriveOrAbsolutePath(fileName)) {
    throw new Error('profile pack must be a file name, not a drive or absolute path');
  }
  return fileName;
}

function isDriveOrAbsolutePath(value: string): boolean {
  return drivePathPattern.test(value) || path.win32.isAbsolute(value) || path.posix.isAbsolute(value);
}
