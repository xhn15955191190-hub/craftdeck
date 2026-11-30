import { z } from 'zod';

const safeIdPattern = /^[A-Za-z0-9_-]+$/;

export const workflowKinds = [
  'daily_play',
  'ai_companion',
  'modpack_learning',
  'troubleshooting',
  'low_performance',
  'high_performance'
] as const;

export type WorkflowKind = (typeof workflowKinds)[number];

export const workflowOperations = [
  'preLaunchHealthCheck',
  'launchMinecraft',
  'optionalStartBot',
  'startBot',
  'loadKnowledgeSummary',
  'openPetChat',
  'indexModpack',
  'importKnowledgeResourcepacks',
  'importKnowledgeDocuments',
  'importRecipes',
  'showIndexStats',
  'collectLogs',
  'exportGameDiagnostics',
  'optionalAiAnalyzeLogs',
  'applyLowPerformanceProfile',
  'showPerformanceAdvice',
  'applyHighPerformanceProfile',
  'showSafetyLimitAdvice'
] as const;

export type WorkflowOperation = (typeof workflowOperations)[number];

export const workflowDefinitionSchema = z.object({
  id: z.enum(workflowKinds),
  name: z.string().min(1),
  description: z.string().default('')
});

export type WorkflowDefinition = z.infer<typeof workflowDefinitionSchema>;

export const workflowContextSchema = z.object({
  selectedVersionId: z.string().default(''),
  minecraftRoot: z.string().default(''),
  javaPath: z.string().default(''),
  profileId: z.string().default(''),
  modpackPath: z.string().default(''),
  resourcepacksPath: z.string().default(''),
  documentsPath: z.string().default(''),
  recipesPath: z.string().default(''),
  startBot: z.boolean().default(false),
  aiAnalysis: z.boolean().default(false)
});

export type WorkflowContext = z.infer<typeof workflowContextSchema>;

export const workflowStepSchema = z.object({
  id: z.string().min(1).regex(safeIdPattern),
  label: z.string().min(1),
  operation: z.enum(workflowOperations),
  payload: z.record(z.string(), z.unknown()).default({}),
  optional: z.boolean().default(false),
  stopsOnFailure: z.boolean().default(true)
});

export type WorkflowStep = z.infer<typeof workflowStepSchema>;

export const workflowPlanSchema = z.object({
  workflowId: z.enum(workflowKinds),
  name: z.string().min(1),
  description: z.string().default(''),
  context: workflowContextSchema,
  steps: z.array(workflowStepSchema),
  createdAt: z.string().default('')
});

export type WorkflowPlan = z.infer<typeof workflowPlanSchema>;

export const workflowStoreSchema = z.object({
  workflows: z.array(workflowDefinitionSchema).default([])
});

export type WorkflowStore = z.infer<typeof workflowStoreSchema>;

export type WorkflowStepResult = {
  ok: boolean;
  message?: string;
  data?: unknown;
};

export type WorkflowExecutedStep = WorkflowStepResult & {
  stepId: string;
  operation: WorkflowOperation;
  label: string;
  startedAt: string;
  finishedAt: string;
};

export type WorkflowRunStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export type WorkflowRunSnapshot = {
  runId: string;
  workflowId: WorkflowKind;
  status: WorkflowRunStatus;
  currentStepId?: string;
  startedAt: string;
  finishedAt?: string;
  steps: WorkflowExecutedStep[];
  error?: string;
};

export type WorkflowRunResult = WorkflowRunSnapshot & {
  plan: WorkflowPlan;
};
