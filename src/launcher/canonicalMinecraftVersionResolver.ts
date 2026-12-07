import fs from 'node:fs/promises';
import path from 'node:path';
import { isNonSymlinkRealpathEquivalent } from './pathSecurity.js';
import { parseLauncherInstanceId } from './launcherInstanceSchemas.js';

const MAX_VERSION_JSON_BYTES = 2 * 1024 * 1024;
// Exact Java IDs, not display titles or substrings of user-editable pack names.
// Mojang's 2026 numbering uses 26.1[-snapshot-1|-pre-1|-rc-1], while
// legacy builds use 1.21.11[-pre1|-rc1] and weekly IDs such as 25w46a.
const LEGACY_VERSION_PATTERN = /^1\.(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))?(?:-(?:pre|rc)[1-9]\d*)?$/u;
const YEAR_VERSION_PATTERN = /^(?:2[6-9]|[3-9]\d)\.[1-9]\d*(?:\.(?:0|[1-9]\d*))?(?:-(?:snapshot|pre|rc)-[1-9]\d*)?$/u;
const WEEKLY_SNAPSHOT_PATTERN = /^\d{2}w(?:0[1-9]|[1-4]\d|5[0-3])[a-z]$/u;

declare const canonicalMinecraftVersionBrand: unique symbol;

export type CanonicalMinecraftVersion = string & {
  readonly [canonicalMinecraftVersionBrand]: true;
};

export type CanonicalMinecraftVersionSource =
  | 'client_version'
  | 'inherits_from'
  | 'version_metadata'
  | 'vanilla_version_id';

export type ResolvedMinecraftVersion = {
  minecraftVersion: CanonicalMinecraftVersion;
  source: CanonicalMinecraftVersionSource;
  resolverRevision: typeof CANONICAL_MINECRAFT_VERSION_RESOLVER_REVISION;
};

export type CanonicalMinecraftVersionErrorCode =
  | 'launcher_minecraft_version_unresolved'
  | 'launcher_minecraft_version_ambiguous'
  | 'launcher_minecraft_version_metadata_invalid'
  | 'launcher_minecraft_version_conflict';

export const CANONICAL_MINECRAFT_VERSION_RESOLVER_REVISION = 'canonical-minecraft-version-v2';

export class CanonicalMinecraftVersionError extends Error {
  constructor(readonly code: CanonicalMinecraftVersionErrorCode) {
    super('Minecraft version metadata could not be resolved safely.');
    this.name = 'CanonicalMinecraftVersionError';
  }
}

export function resolveCanonicalMinecraftVersion(
  metadata: unknown,
  versionId: string
): ResolvedMinecraftVersion {
  const trustedVersionId = parseTrustedVersionId(versionId);
  if (!isRecord(metadata)) throw versionError('launcher_minecraft_version_metadata_invalid');

  const candidates: Array<{
    minecraftVersion: CanonicalMinecraftVersion;
    source: CanonicalMinecraftVersionSource;
  }> = [];

  addRequiredVersionField(candidates, metadata, 'clientVersion', 'client_version');
  addRequiredVersionField(candidates, metadata, 'inheritsFrom', 'inherits_from');
  addOptionalVersionMetadata(candidates, metadata.id);
  if (isCanonicalMinecraftVersionId(trustedVersionId)) {
    candidates.push({
      minecraftVersion: trustedVersionId as CanonicalMinecraftVersion,
      source: 'vanilla_version_id'
    });
  }

  const distinctVersions = new Set(candidates.map((candidate) => candidate.minecraftVersion));
  if (distinctVersions.size > 1) throw versionError('launcher_minecraft_version_conflict');
  const resolved = candidates[0];
  if (!resolved) throw versionError('launcher_minecraft_version_unresolved');

  return {
    ...resolved,
    resolverRevision: CANONICAL_MINECRAFT_VERSION_RESOLVER_REVISION
  };
}

export async function resolveInstalledCanonicalMinecraftVersion(
  minecraftRoot: string,
  versionId: string
): Promise<ResolvedMinecraftVersion> {
  const metadata = await readTrustedMinecraftVersionJson(minecraftRoot, versionId);
  return resolveCanonicalMinecraftVersion(metadata, versionId);
}

export async function readTrustedMinecraftVersionJson(
  minecraftRoot: string,
  versionId: string
): Promise<Record<string, unknown>> {
  const trustedVersionId = parseTrustedVersionId(versionId);
  try {
    const requestedRoot = path.resolve(minecraftRoot);
    const rootStats = await fs.lstat(requestedRoot);
    if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) throw metadataInvalid();
    const realRoot = await fs.realpath(requestedRoot);
    if (!(await isNonSymlinkRealpathEquivalent(requestedRoot, realRoot))) throw metadataInvalid();

    const versionPath = path.join(realRoot, 'versions', trustedVersionId);
    if (!isStrictChild(realRoot, versionPath)) throw metadataInvalid();
    const versionStats = await fs.lstat(versionPath);
    if (versionStats.isSymbolicLink() || !versionStats.isDirectory()) throw metadataInvalid();
    const realVersionPath = await fs.realpath(versionPath);
    if (!samePath(versionPath, realVersionPath) || !isStrictChild(realRoot, realVersionPath)) {
      throw metadataInvalid();
    }

    const jsonPath = path.join(realVersionPath, `${trustedVersionId}.json`);
    if (!isStrictChild(realVersionPath, jsonPath)) throw metadataInvalid();
    const jsonStats = await fs.lstat(jsonPath);
    if (jsonStats.isSymbolicLink() || !jsonStats.isFile() || jsonStats.size > MAX_VERSION_JSON_BYTES) {
      throw metadataInvalid();
    }
    const realJsonPath = await fs.realpath(jsonPath);
    if (!samePath(jsonPath, realJsonPath) || !isStrictChild(realVersionPath, realJsonPath)) {
      throw metadataInvalid();
    }

    const parsed = JSON.parse(await fs.readFile(realJsonPath, 'utf8')) as unknown;
    if (!isRecord(parsed)) throw metadataInvalid();
    return parsed;
  } catch (error) {
    if (error instanceof CanonicalMinecraftVersionError) throw error;
    throw metadataInvalid();
  }
}

function addRequiredVersionField(
  candidates: Array<{ minecraftVersion: CanonicalMinecraftVersion; source: CanonicalMinecraftVersionSource }>,
  metadata: Record<string, unknown>,
  field: 'clientVersion' | 'inheritsFrom',
  source: CanonicalMinecraftVersionSource
): void {
  const value = metadata[field];
  if (value === undefined) return;
  if (typeof value !== 'string' || !isCanonicalMinecraftVersionId(value)) throw metadataInvalid();
  candidates.push({ minecraftVersion: value as CanonicalMinecraftVersion, source });
}

function addOptionalVersionMetadata(
  candidates: Array<{ minecraftVersion: CanonicalMinecraftVersion; source: CanonicalMinecraftVersionSource }>,
  value: unknown
): void {
  if (value === undefined) return;
  if (typeof value !== 'string') throw metadataInvalid();
  if (!isCanonicalMinecraftVersionId(value)) return;
  candidates.push({
    minecraftVersion: value as CanonicalMinecraftVersion,
    source: 'version_metadata'
  });
}

/** Recognizes exact version syntax; it does not attest that a build is published. */
export function isCanonicalMinecraftVersionId(value: string): boolean {
  return value.length <= 100 && (LEGACY_VERSION_PATTERN.test(value)
    || YEAR_VERSION_PATTERN.test(value) || WEEKLY_SNAPSHOT_PATTERN.test(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStrictChild(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return Boolean(relative)
    && relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
}

function samePath(left: string, right: string): boolean {
  const normalizedLeft = path.normalize(left);
  const normalizedRight = path.normalize(right);
  return process.platform === 'win32'
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

function metadataInvalid(): CanonicalMinecraftVersionError {
  return versionError('launcher_minecraft_version_metadata_invalid');
}

function parseTrustedVersionId(value: string): string {
  try {
    return parseLauncherInstanceId(value);
  } catch {
    throw metadataInvalid();
  }
}

function versionError(code: CanonicalMinecraftVersionErrorCode): CanonicalMinecraftVersionError {
  return new CanonicalMinecraftVersionError(code);
}
