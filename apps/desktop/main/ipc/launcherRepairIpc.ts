import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { ipcMain, type IpcMainInvokeEvent, shell } from 'electron';
import {
  validateDownloadSourceSettingsRequest,
  validateLauncherRepairOpenTargetRequest,
  validateLauncherRepairPlanRequest,
  validateLauncherRepairStartRequest
} from '../../../../src/desktop/ipcValidation.js';
import { DownloadManager, isDownloadQueueActive } from '../../../../src/launcher/downloadManager.js';
import {
  repairRunFailure,
  type RepairRunIdentity,
  repairRunIdentitySchema,
  type RepairRunOperationResult,
  repairRunSuccess
} from '../../../../src/launcher/downloadSchemas.js';
import { readDownloadSourceSettings, saveDownloadSourceSettings } from '../../../../src/launcher/downloadSources.js';
import { createRepairPlan } from '../../../../src/launcher/repairPlanner.js';
import type { MainIpcContext } from '../main.js';

export function registerLauncherRepairIpc(ctx: MainIpcContext): void {
  const {
    cancelRepairRun,
    downloadSourcesPath,
    emptyDownloadSnapshot,
    parseRepairControl,
    replaceDownloadManager,
    requireTrustedMainWindowFrame
  } = ctx;

  async function withRepairResource(action: () => Promise<RepairRunOperationResult>): Promise<RepairRunOperationResult> {
    try {
      return await ctx.fullLauncher.withResourceMutation(action);
    } catch {
      return repairRunFailure(
        'operation_failed',
        '请先结束游戏或其他资源操作，再进行文件修复。',
        ctx.downloadManager?.getSnapshot() ?? emptyDownloadSnapshot()
      );
    }
  }

  ipcMain.handle('launcher:repair:sources:read', async (event) => {
    requireTrustedMainWindowFrame(event);
    return readDownloadSourceSettings(downloadSourcesPath);
  });
  ipcMain.handle('launcher:repair:sources:save', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const settings = validateDownloadSourceSettingsRequest(payload);
    return saveDownloadSourceSettings(settings, downloadSourcesPath);
  });
  ipcMain.handle('launcher:repair:plan', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const request = validateLauncherRepairPlanRequest(payload);
    if (ctx.downloadManager && isDownloadQueueActive(ctx.downloadManager.getSnapshot().status)) {
      throw new Error('当前下载队列仍在运行或暂停中，请先完成或取消后再重新扫描。');
    }
    const sourceSettings = await readDownloadSourceSettings(downloadSourcesPath);
    const nextPlan = await createRepairPlan({ ...request, sourceSettings });
    if (ctx.downloadManager && isDownloadQueueActive(ctx.downloadManager.getSnapshot().status)) {
      throw new Error('扫描期间下载队列已启动，请先完成或取消后再重新扫描。');
    }
    ctx.activeRepairPlan = nextPlan;
    return nextPlan;
  });
  ipcMain.handle('launcher:repair:start', async (event, payload: unknown): Promise<RepairRunOperationResult> => {
    requireTrustedMainWindowFrame(event);
    return withRepairResource(async () => {
      const currentSnapshot = ctx.downloadManager?.getSnapshot() ?? emptyDownloadSnapshot();
      if (ctx.downloadManager && isDownloadQueueActive(currentSnapshot.status)) {
        return repairRunFailure('active_run', '已有修复任务正在运行，请先完成或取消。', currentSnapshot);
      }
      try {
        const request = validateLauncherRepairStartRequest(payload);
        if (!request.confirm) {
          return repairRunFailure('invalid_state', '开始下载前需要用户明确确认。', currentSnapshot);
        }
        if (
          !ctx.activeRepairPlan
          || path.resolve(ctx.activeRepairPlan.minecraftRoot) !== path.resolve(request.minecraftRoot)
          || ctx.activeRepairPlan.versionId !== request.versionId
        ) {
          return repairRunFailure('invalid_state', '请先为当前实例生成并检查修复计划。', currentSnapshot);
        }
        const run: RepairRunIdentity = repairRunIdentitySchema.parse({
          runId: randomUUID(),
          versionId: ctx.activeRepairPlan.versionId,
          minecraftRoot: path.resolve(ctx.activeRepairPlan.minecraftRoot)
        });
        const nextManager = new DownloadManager({ minecraftRoot: ctx.activeRepairPlan.minecraftRoot });
        nextManager.createQueue(ctx.activeRepairPlan, run);
        replaceDownloadManager(nextManager);
        ctx.mainWindow?.webContents.send('launcher:repair:progress', nextManager.getSnapshot());
        return repairRunSuccess(await nextManager.startQueue());
      } catch {
        return repairRunFailure(
          'operation_failed',
          '启动修复任务失败，请重新生成修复计划后再试。',
          ctx.downloadManager?.getSnapshot() ?? currentSnapshot
        );
      }
    });
  });
  ipcMain.handle('launcher:repair:pause', async (event, payload: unknown): Promise<RepairRunOperationResult> => {
    requireTrustedMainWindowFrame(event);
    const control = parseRepairControl(payload, ['pending', 'downloading', 'verifying']);
    if (!control.ok) return control.result;
    return repairRunSuccess(control.manager.pause());
  });
  ipcMain.handle('launcher:repair:resume', async (event, payload: unknown): Promise<RepairRunOperationResult> => {
    requireTrustedMainWindowFrame(event);
    return withRepairResource(async () => {
      const control = parseRepairControl(payload, ['paused']);
      if (!control.ok) return control.result;
      try {
        return repairRunSuccess(await control.manager.startQueue());
      } catch {
        return repairRunFailure('operation_failed', '继续修复任务失败。', control.manager.getSnapshot());
      }
    });
  });
  ipcMain.handle('launcher:repair:retry', async (event, payload: unknown): Promise<RepairRunOperationResult> => {
    requireTrustedMainWindowFrame(event);
    return withRepairResource(async () => {
      const control = parseRepairControl(payload, ['failed']);
      if (!control.ok) return control.result;
      const previousRun = control.snapshot.run!;
      const retryRun: RepairRunIdentity = {
        runId: randomUUID(),
        versionId: previousRun.versionId,
        minecraftRoot: previousRun.minecraftRoot
      };
      try {
        return repairRunSuccess(await control.manager.retryFailed(retryRun));
      } catch {
        return repairRunFailure('operation_failed', '重试修复任务失败。', control.manager.getSnapshot());
      }
    });
  });
  ipcMain.handle('launcher:repair:snapshot', async (event) => {
    requireTrustedMainWindowFrame(event);
    return ctx.downloadManager?.getSnapshot() ?? emptyDownloadSnapshot();
  });
  ipcMain.handle('launcher:repair:openTarget', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    const request = validateLauncherRepairOpenTargetRequest(payload);
    return shell.openPath(path.dirname(request.targetPath));
  });
  ipcMain.handle('launcher:repair:cancelNow', async (event, payload: unknown) => {
    requireTrustedMainWindowFrame(event);
    return cancelRepairRun(payload);
  });
  ipcMain.on('launcher:repair:cancelNow', (event, payload: unknown) => {
    try {
      requireTrustedMainWindowFrame(event as IpcMainInvokeEvent);
    } catch {
      event.reply(
        'launcher:repair:cancelNow:result',
        repairRunFailure('operation_failed', '不受信任的调用方。', ctx.downloadManager?.getSnapshot() ?? emptyDownloadSnapshot())
      );
      return;
    }
    void cancelRepairRun(payload).then((result) => {
      event.reply('launcher:repair:cancelNow:result', result);
    });
  });
}
