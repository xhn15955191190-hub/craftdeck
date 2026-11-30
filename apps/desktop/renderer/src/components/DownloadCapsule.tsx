import React from 'react';
import type { GameInstallationSnapshot } from '../../../../../src/desktop/gameInstallationSchemas.js';
import type { ContentTaskSnapshot } from '../../../../../src/desktop/launcherContentSchemas.js';
import type { DownloadQueueSnapshot } from '../../../../../src/launcher/downloadSchemas.js';
import type { CraftDeckApi } from '../api/launcherApi.js';
import { Button } from './UiPrimitives.js';

export function DownloadCapsule({
  api,
  gameInstall,
  contentInstall,
  repairInstall
}: {
  api: CraftDeckApi;
  gameInstall: GameInstallationSnapshot | null;
  contentInstall: ContentTaskSnapshot | null;
  repairInstall: DownloadQueueSnapshot | null;
}) {
  const activeGame = gameInstall && ['queued', 'running', 'canceling'].includes(gameInstall.status) ? gameInstall : null;
  const activeRepair = repairInstall && ['pending', 'downloading', 'verifying', 'paused'].includes(repairInstall.status) ? repairInstall : null;
  const activeContent = contentInstall && ['running', 'canceling'].includes(contentInstall.status) ? contentInstall : null;

  if (!activeGame && !activeRepair && !activeContent) return null;

  let label = '正在执行下载任务';
  let percent = 0;
  let onCancel: (() => void) | undefined;

  if (activeGame) {
    label = `安装游戏 ${activeGame.request.instanceId}（${activeGame.currentStep ?? '准备中'}）`;
    const total = activeGame.progress?.totalBytes || 0;
    const done = activeGame.progress?.bytes || 0;
    percent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 12;
    onCancel = () => void api.games.cancel({ runId: activeGame.runId });
  } else if (activeRepair) {
    label = `修复资源文件（${activeRepair.status}）`;
    percent = activeRepair.totalBytes > 0
      ? Math.min(100, Math.round((activeRepair.downloadedBytes / activeRepair.totalBytes) * 100))
      : 15;
    onCancel = activeRepair.run ? () => void api.repair.cancelNow({ runId: activeRepair.run!.runId }) : undefined;
  } else if (activeContent) {
    label = `下载资源（${activeContent.completed}/${activeContent.total || 1}）`;
    percent = activeContent.total > 0 ? Math.round((activeContent.completed / activeContent.total) * 100) : 20;
    const runId = activeContent.runId;
    onCancel = runId ? () => void api.content.cancel({ runId }) : undefined;
  }

  return (
    <div className="cd-download-capsule" role="status" data-testid="download-capsule">
      <div className="cd-row">
        <span className="cd-truncate" style={{ fontSize: 12.5, fontWeight: 600 }}>{label}</span>
        <span className="tabular" style={{ fontSize: 12, color: 'var(--ink-muted)' }}>{percent}%</span>
      </div>
      <div className="cd-progress-track">
        <div className="cd-progress-fill" style={{ width: `${percent}%` }} />
      </div>
      {onCancel && (
        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <Button size="sm" onClick={onCancel}>取消</Button>
        </div>
      )}
    </div>
  );
}
