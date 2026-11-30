import { z } from 'zod';
import { launcherInstanceIdSchema } from '../launcher/launcherInstanceSchemas.js';

export const GAME_INSTALLATION_IPC = {
  catalog: 'game-installation:catalog', loaders: 'game-installation:loaders', start: 'game-installation:start',
  snapshot: 'game-installation:snapshot', cancel: 'game-installation:cancel', resume: 'game-installation:resume'
} as const;
export const gameInstallationLoaderSchema = z.enum(['vanilla', 'forge', 'fabric', 'quilt', 'neoforge']);
export type GameInstallationLoader = z.infer<typeof gameInstallationLoaderSchema>;
export const gameInstallationRequestSchema = z.object({
  minecraftRoot: z.string().min(1).max(2048),
  instanceId: z.string().refine((value) => launcherInstanceIdSchema.safeParse(value).success),
  minecraftVersion: z.string().min(1).max(100).regex(/^[A-Za-z0-9_.+-]+$/),
  loader: gameInstallationLoaderSchema,
  loaderVersion: z.string().min(1).max(100).regex(/^[A-Za-z0-9_.+-]+$/).optional(),
  javaPath: z.string().min(1).max(2048).optional()
}).strict();
export type GameInstallationRequest = z.infer<typeof gameInstallationRequestSchema>;
export const gameInstallationProvenanceSchema = z.object({
  type: z.enum(['launcher', 'modrinth', 'curseforge', 'local-import']),
  projectId: z.string().max(200).optional(), versionId: z.string().max(200).optional()
}).strict();
export type GameInstallationProvenance = z.infer<typeof gameInstallationProvenanceSchema>;
export const gameInstallationStepSchema = z.object({
  id: z.enum(['java', 'minecraft', 'loader', 'dependencies', 'natives', 'commit']),
  label: z.string(), status: z.enum(['pending', 'running', 'completed', 'failed', 'canceled'])
});
export type GameInstallationStep = z.infer<typeof gameInstallationStepSchema>;
export const gameInstallationSnapshotSchema = z.object({
  schemaVersion: z.literal(1), runId: z.string().uuid(), request: gameInstallationRequestSchema,
  provenance: gameInstallationProvenanceSchema,
  status: z.enum(['queued', 'running', 'canceling', 'canceled', 'interrupted', 'failed', 'needs_java', 'ready']),
  steps: z.array(gameInstallationStepSchema), currentStep: gameInstallationStepSchema.shape.id.optional(),
  progress: z.object({
    completed: z.number().nonnegative(),
    total: z.number().nonnegative(),
    bytes: z.number().nonnegative(),
    totalBytes: z.number().nonnegative(),
    /** Rolling download speed (bytes/sec); omitted when not yet measurable. */
    speedBytesPerSec: z.number().nonnegative().optional(),
    /** Estimated seconds remaining at current speed; omitted when unknown. */
    etaSeconds: z.number().nonnegative().optional()
  }),
  createdAt: z.string(), updatedAt: z.string(), message: z.string(), errorCode: z.string().optional(),
  stagingGeneration: z.number().int().nonnegative().optional(),
  stagingQuarantined: z.boolean().optional(),
  versionId: z.string(), gameDir: z.string(), javaPath: z.string().optional(), installationRecordPath: z.string()
});
export type GameInstallationSnapshot = z.infer<typeof gameInstallationSnapshotSchema>;
export const gameInstallationRecordSchema = z.object({
  schemaVersion: z.literal(1), status: z.literal('ready'), runId: z.string().uuid(), instanceId: z.string(),
  gameDir: z.string(), minecraftVersion: z.string(), loader: gameInstallationLoaderSchema,
  loaderVersion: z.string().optional(), javaPath: z.string().optional(), provenance: gameInstallationProvenanceSchema,
  installedAt: z.string(), installer: z.enum(['@xmcl/installer@6.1.2', '@xmcl/installer@6.3.7'])
}).strict();
export type GameInstallationRecord = z.infer<typeof gameInstallationRecordSchema>;
export type GameVersionCatalog = {
  latest: { release: string; snapshot: string };
  versions: Array<{ id: string; type: string; releaseTime: string }>;
};
export type LoaderVersionCatalog = {
  minecraftVersion: string; loader: GameInstallationLoader;
  versions: Array<{ version: string; recommended?: boolean; stable?: boolean }>;
};
