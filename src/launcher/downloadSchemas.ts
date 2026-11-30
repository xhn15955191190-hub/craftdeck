import { z } from 'zod';

export const downloadSourceSettingsSchema = z.object({
  selectedSource: z.enum(['official', 'bmclapi', 'customMirror']).default('official'),
  customMirrorBaseUrl: z.string().default('')
});

export type DownloadSourceSettings = z.infer<typeof downloadSourceSettingsSchema>;
export const defaultDownloadSourceSettings: DownloadSourceSettings = downloadSourceSettingsSchema.parse({});

export const repairItemTypeSchema = z.enum([
  'version_json',
  'version_jar',
  'library',
  'assets_index',
  'assets_object',
  'native'
]);

export type RepairItemType = z.infer<typeof repairItemTypeSchema>;

export const repairItemSchema = z.object({
  id: z.string().min(1),
  type: repairItemTypeSchema,
  label: z.string().min(1),
  targetPath: z.string().min(1),
  relativePath: z.string(),
  url: z.string().optional(),
  sha1: z.string().regex(/^[a-f0-9]{40}$/i).optional(),
  size: z.number().int().nonnegative().optional(),
  source: z.enum(['official', 'bmclapi', 'customMirror']),
  canAutoRepair: z.boolean(),
  reason: z.string().min(1)
});

export type RepairItem = z.infer<typeof repairItemSchema>;

export const repairPlanSchema = z.object({
  versionId: z.string().min(1),
  minecraftRoot: z.string().min(1),
  generatedAt: z.string().min(1),
  missingVersionJar: z.array(repairItemSchema),
  missingLibraries: z.array(repairItemSchema),
  missingAssetsIndex: z.array(repairItemSchema),
  missingAssetsObjects: z.array(repairItemSchema),
  missingNatives: z.array(repairItemSchema),
  unsupportedItems: z.array(repairItemSchema),
  warnings: z.array(z.string()),
  summary: z.object({
    autoRepairCount: z.number().int().nonnegative(),
    manualCount: z.number().int().nonnegative(),
    totalDownloadBytes: z.number().int().nonnegative()
  })
});

export type RepairPlan = z.infer<typeof repairPlanSchema>;

export const downloadTaskStatusSchema = z.enum([
  'pending',
  'downloading',
  'verifying',
  'completed',
  'failed',
  'canceled'
]);

export type DownloadTaskStatus = z.infer<typeof downloadTaskStatusSchema>;

export const repairRunIdentitySchema = z.object({
  runId: z.string().uuid(),
  versionId: z.string().min(1),
  minecraftRoot: z.string().min(1)
}).strict();

export type RepairRunIdentity = z.infer<typeof repairRunIdentitySchema>;

export type DownloadQueueStatus =
  | 'idle'
  | 'pending'
  | 'downloading'
  | 'paused'
  | 'verifying'
  | 'completed'
  | 'failed'
  | 'canceled';

export type RepairUiState =
  | 'idle'
  | 'planning'
  | 'downloading'
  | 'verifying'
  | 'completed'
  | 'failed'
  | 'cancelled';

export function deriveRepairUiState(planning: boolean, queueStatus: DownloadQueueStatus): RepairUiState {
  if (planning) return 'planning';
  if (queueStatus === 'verifying') return 'verifying';
  if (queueStatus === 'completed') return 'completed';
  if (queueStatus === 'failed') return 'failed';
  if (queueStatus === 'canceled') return 'cancelled';
  if (queueStatus === 'pending' || queueStatus === 'downloading' || queueStatus === 'paused') return 'downloading';
  return 'idle';
}

export type DownloadQueueTask = {
  id: string;
  item: RepairItem;
  status: DownloadTaskStatus;
  downloadedBytes: number;
  error?: string;
};

export type DownloadQueueSnapshot = {
  run: RepairRunIdentity | null;
  status: DownloadQueueStatus;
  tasks: DownloadQueueTask[];
  currentFile?: string;
  totalBytes: number;
  downloadedBytes: number;
  speedBytesPerSecond?: number;
  startedAt?: string;
  finishedAt?: string;
  logs: string[];
};

export type RepairRunControlErrorCode =
  | 'active_run'
  | 'no_active_run'
  | 'stale_run'
  | 'invalid_run_id'
  | 'invalid_state'
  | 'operation_failed';

export type RepairRunOperationResult =
  | { ok: true; snapshot: DownloadQueueSnapshot }
  | {
    ok: false;
    error: { code: RepairRunControlErrorCode; message: string };
    snapshot: DownloadQueueSnapshot;
  };

export function repairRunSuccess(snapshot: DownloadQueueSnapshot): RepairRunOperationResult {
  return { ok: true, snapshot };
}

export function repairRunFailure(
  code: RepairRunControlErrorCode,
  message: string,
  snapshot: DownloadQueueSnapshot
): RepairRunOperationResult {
  return { ok: false, error: { code, message }, snapshot };
}

export function shouldAcceptRepairProgress(
  current: DownloadQueueSnapshot,
  incoming: DownloadQueueSnapshot
): boolean {
  if (!current.run) return Boolean(incoming.run) || incoming.status === 'idle';
  return incoming.run?.runId === current.run.runId;
}

export function isRepairSnapshotForInstance(
  snapshot: DownloadQueueSnapshot,
  versionId: string,
  minecraftRoot: string
): boolean {
  return Boolean(
    snapshot.run
    && snapshot.run.versionId === versionId
    && normalizePathForComparison(snapshot.run.minecraftRoot) === normalizePathForComparison(minecraftRoot)
  );
}

function normalizePathForComparison(value: string): string {
  return value.trim().replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
}
