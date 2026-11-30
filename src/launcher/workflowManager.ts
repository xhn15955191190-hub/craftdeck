import fs from 'node:fs/promises';
import path from 'node:path';
import {
  workflowContextSchema,
  workflowKinds,
  workflowPlanSchema,
  workflowStoreSchema,
  type WorkflowContext,
  type WorkflowDefinition,
  type WorkflowKind,
  type WorkflowOperation,
  type WorkflowPlan,
  type WorkflowRunResult,
  type WorkflowRunSnapshot,
  type WorkflowStep,
  type WorkflowStepResult,
  type WorkflowStore
} from './workflowSchemas.js';

export const defaultWorkflowsPath = './data/workflows.json';

const builtInWorkflows: Record<WorkflowKind, WorkflowDefinition> = {
  daily_play: {
    id: 'daily_play',
    name: '日常游玩',
    description: '启动前健康检查后启动 Minecraft，并可选启动 bot。'
  },
  ai_companion: {
    id: 'ai_companion',
    name: 'AI 陪玩',
    description: '启动 Minecraft、启动 bot、加载知识库摘要，并打开桌宠聊天。'
  },
  modpack_learning: {
    id: 'modpack_learning',
    name: '整合包学习',
    description: '索引整合包、导入资源包语言、文档和配方导出。'
  },
  troubleshooting: {
    id: 'troubleshooting',
    name: '故障诊断',
    description: '健康检查、日志收集、导出诊断包，并可选 AI 只读分析。'
  },
  low_performance: {
    id: 'low_performance',
    name: '低性能模式',
    description: '应用保守启动模板并显示低性能建议。'
  },
  high_performance: {
    id: 'high_performance',
    name: '高性能模式',
    description: '应用较高性能模板，检查环境并显示安全上限建议。'
  }
};

export type StepExecutor = (
  step: WorkflowStep,
  runId: string,
  context: WorkflowContext
) => Promise<WorkflowStepResult> | WorkflowStepResult;

export async function readWorkflowStore(filePath = defaultWorkflowsPath): Promise<WorkflowStore> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = workflowStoreSchema.parse(JSON.parse(raw));
    return mergeBuiltIns(parsed);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { workflows: listWorkflows() };
    }
    throw error;
  }
}

export async function ensureWorkflowStore(filePath = defaultWorkflowsPath): Promise<WorkflowStore> {
  const store = await readWorkflowStore(filePath);
  await fs.mkdir(path.dirname(path.resolve(filePath)), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
  return store;
}

export function listWorkflows(): WorkflowDefinition[] {
  return workflowKinds.map((kind) => builtInWorkflows[kind]);
}

export function previewWorkflow(workflowId: WorkflowKind, contextInput: Partial<WorkflowContext> = {}): WorkflowPlan {
  const workflow = builtInWorkflows[workflowId];
  if (!workflow) throw new Error(`unknown workflow: ${workflowId}`);
  const context = workflowContextSchema.parse(contextInput);
  return workflowPlanSchema.parse({
    workflowId,
    name: workflow.name,
    description: workflow.description,
    context,
    steps: buildWorkflowSteps(workflowId, context),
    createdAt: new Date().toISOString()
  });
}

export function buildWorkflowSteps(workflowId: WorkflowKind, context: WorkflowContext): WorkflowStep[] {
  switch (workflowId) {
    case 'daily_play':
      return compactSteps([
        step('preLaunchHealthCheck', '启动前健康检查', context),
        step('launchMinecraft', '启动 Minecraft', context),
        step('optionalStartBot', '可选启动 bot', context, { optional: true })
      ]);
    case 'ai_companion':
      return [
        step('preLaunchHealthCheck', '启动前健康检查', context),
        step('launchMinecraft', '启动 Minecraft', context),
        step('startBot', '启动 bot', context),
        step('loadKnowledgeSummary', '加载当前整合包知识库摘要', context),
        step('openPetChat', '打开桌宠聊天面板', context)
      ];
    case 'modpack_learning':
      return compactSteps([
        step('indexModpack', '索引整合包', { packPath: context.modpackPath }),
        step('importKnowledgeResourcepacks', '导入资源包语言', { inputPath: context.resourcepacksPath }),
        context.documentsPath
          ? step('importKnowledgeDocuments', '导入文档资料', { inputPath: context.documentsPath })
          : undefined,
        context.recipesPath ? step('importRecipes', '导入配方导出', { inputDir: context.recipesPath }) : undefined,
        step('showIndexStats', '显示索引统计', context, { optional: true })
      ]);
    case 'troubleshooting':
      return compactSteps([
        step('preLaunchHealthCheck', '启动前健康检查', context),
        step('collectLogs', '收集 latest.log / crash report', context),
        step('exportGameDiagnostics', '导出游戏诊断包', context),
        context.aiAnalysis ? step('optionalAiAnalyzeLogs', 'AI 只读分析日志', context, { optional: true }) : undefined
      ]);
    case 'low_performance':
      return [
        step('applyLowPerformanceProfile', '应用低性能启动模板', context),
        step('showPerformanceAdvice', '显示低性能建议', { mode: 'low' }, { optional: true })
      ];
    case 'high_performance':
      return [
        step('applyHighPerformanceProfile', '应用高性能启动模板', context),
        step('preLaunchHealthCheck', '启动前健康检查', context),
        step('showSafetyLimitAdvice', '显示安全上限建议', { mode: 'high' }, { optional: true })
      ];
    default:
      throw new Error(`unknown workflow: ${workflowId satisfies never}`);
  }
}

export class WorkflowRunner {
  private runs = new Map<string, WorkflowRunSnapshot>();
  private canceled = new Set<string>();
  private readonly executeStep: StepExecutor;

  constructor(options: { executeStep?: StepExecutor } = {}) {
    this.executeStep = options.executeStep ?? (async (step) => ({
      ok: true,
      message: `${step.label} 已跳过：未配置执行器。`
    }));
  }

  runWorkflow(workflowId: WorkflowKind, context: Partial<WorkflowContext> = {}): {
    runId: string;
    result: Promise<WorkflowRunResult>;
  } {
    const plan = previewWorkflow(workflowId, context);
    const runId = createRunId(workflowId);
    const snapshot: WorkflowRunSnapshot = {
      runId,
      workflowId,
      status: 'running',
      startedAt: new Date().toISOString(),
      steps: []
    };
    this.runs.set(runId, snapshot);
    const result = this.executePlan(runId, plan);
    return { runId, result };
  }

  cancelWorkflow(runId: string): boolean {
    const snapshot = this.runs.get(runId);
    if (!snapshot || snapshot.status !== 'running') return false;
    this.canceled.add(runId);
    return true;
  }

  getWorkflowStatus(runId: string): WorkflowRunSnapshot | undefined {
    const snapshot = this.runs.get(runId);
    return snapshot ? { ...snapshot, steps: [...snapshot.steps] } : undefined;
  }

  private async executePlan(runId: string, plan: WorkflowPlan): Promise<WorkflowRunResult> {
    const snapshot = this.runs.get(runId);
    if (!snapshot) throw new Error(`workflow run not found: ${runId}`);

    for (const currentStep of plan.steps) {
      if (this.canceled.has(runId)) {
        snapshot.status = 'cancelled';
        break;
      }

      snapshot.currentStepId = currentStep.id;
      const startedAt = new Date().toISOString();
      let stepResult: WorkflowStepResult;
      try {
        stepResult = await this.executeStep(currentStep, runId, plan.context);
      } catch (error) {
        stepResult = {
          ok: false,
          message: error instanceof Error ? error.message : String(error)
        };
      }
      if (!stepResult.ok && !stepResult.message?.trim()) {
        stepResult = {
          ...stepResult,
          message: `workflow step failed: ${currentStep.id}`
        };
      }

      const executedStep = {
        ...stepResult,
        stepId: currentStep.id,
        operation: currentStep.operation,
        label: currentStep.label,
        startedAt,
        finishedAt: new Date().toISOString()
      };
      snapshot.steps.push(executedStep);

      if (this.canceled.has(runId)) {
        snapshot.status = 'cancelled';
        break;
      }

      if (!stepResult.ok && currentStep.stopsOnFailure) {
        snapshot.status = 'failed';
        snapshot.error = stepResult.message;
        break;
      }
    }

    if (snapshot.status === 'running') {
      snapshot.status = this.canceled.has(runId) ? 'cancelled' : 'completed';
    }
    snapshot.currentStepId = undefined;
    snapshot.finishedAt = new Date().toISOString();
    this.runs.set(runId, snapshot);
    return { ...snapshot, steps: [...snapshot.steps], plan };
  }
}

const defaultRunner = new WorkflowRunner();

export function runWorkflow(workflowId: WorkflowKind, context: Partial<WorkflowContext> = {}) {
  return defaultRunner.runWorkflow(workflowId, context);
}

export function cancelWorkflow(runId: string): boolean {
  return defaultRunner.cancelWorkflow(runId);
}

export function getWorkflowStatus(runId: string): WorkflowRunSnapshot | undefined {
  return defaultRunner.getWorkflowStatus(runId);
}

function step(
  operation: WorkflowOperation,
  label: string,
  payload: Record<string, unknown>,
  options: { optional?: boolean; stopsOnFailure?: boolean } = {}
): WorkflowStep {
  return {
    id: operation,
    label,
    operation,
    payload,
    optional: options.optional ?? false,
    stopsOnFailure: options.stopsOnFailure ?? !(options.optional ?? false)
  };
}

function compactSteps(steps: Array<WorkflowStep | undefined>): WorkflowStep[] {
  return steps.filter((item): item is WorkflowStep => Boolean(item));
}

function mergeBuiltIns(store: WorkflowStore): WorkflowStore {
  const customById = new Map(store.workflows.map((workflow) => [workflow.id, workflow]));
  return {
    workflows: workflowKinds.map((kind) => customById.get(kind) ?? builtInWorkflows[kind])
  };
}

function createRunId(workflowId: WorkflowKind): string {
  return `${workflowId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}
