import React, { useState } from 'react';
import { Play, Stop, Warning, Wrench } from '@phosphor-icons/react';
import type {
  LauncherSettings,
  LauncherVersionInfo,
  MinecraftLauncherSnapshot
} from '../../../../../src/launcher/launcherSchemas.js';
import type { PreLaunchHealthCheckResult } from '../../../../../src/launcher/preLaunchHealthCheck.js';
import type { CraftDeckApi, NavTabId } from '../api/launcherApi.js';
import { Badge, Button, EmptyState } from '../components/UiPrimitives.js';

export function HomeView({
  api,
  settings,
  instances,
  launchStatus,
  healthCheck,
  onSelectInstance,
  onNavigate,
  onOpenInstanceDetail,
  onNotify,
  onRefresh
}: {
  api: CraftDeckApi;
  settings: LauncherSettings;
  instances: LauncherVersionInfo[];
  launchStatus: MinecraftLauncherSnapshot;
  healthCheck: PreLaunchHealthCheckResult | null;
  onSelectInstance: (versionId: string) => Promise<void>;
  onNavigate: (tab: NavTabId) => void;
  onOpenInstanceDetail: (versionId: string) => void;
  onNotify: (msg: string) => void;
  onRefresh: () => Promise<void>;
}) {
  const [starting, setStarting] = useState(false);

  const selected =
    instances.find((item) => item.versionId === settings.selectedVersionId) ?? instances[0];
  const isRunning = launchStatus.status === 'running';
  const blockers = (healthCheck?.items ?? []).filter((item) => !item.ok && item.severity === 'error');
  const firstBlocker = blockers[0];

  async function handleStartOrStop() {
    if (isRunning) {
      await api.launcher.stop();
      await onRefresh();
      onNotify('已请求停止游戏进程');
      return;
    }
    if (!selected) return;
    setStarting(true);
    try {
      const res = await api.launcher.start({
        minecraftRoot: settings.minecraftRoot,
        javaPath: settings.javaPath,
        versionId: selected.versionId
      });
      if (!res.started) {
        onNotify(res.reason || '启动未成功，请检查 Java 或游戏文件');
      } else {
        onNotify(`正在启动 ${selected.versionName || selected.versionId}`);
      }
      await onRefresh();
    } catch (error) {
      onNotify(error instanceof Error ? error.message : '启动游戏失败');
    } finally {
      setStarting(false);
    }
  }

  return (
    <div className="cd-view" data-testid="view-home">
      <div className="cd-view-header">
        <div>
          <h1 className="cd-title">开始游戏</h1>
          <p className="cd-subtitle">选择已安装的实例并启动，或在异常时一键排查。</p>
        </div>
        {instances.length > 0 && (
          <div style={{ width: 240 }}>
            <select
              className="cd-select"
              aria-label="切换游戏实例"
              value={selected?.versionId ?? ''}
              onChange={(e) => void onSelectInstance(e.target.value)}
            >
              {instances.map((item) => (
                <option key={item.versionId} value={item.versionId}>
                  {item.versionName || item.versionId}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      {!selected ? (
        <EmptyState
          title="还没有可用实例"
          description="前往下载页安装 Minecraft 版本，或设置已有 .minecraft 目录。"
          action={
            <div style={{ display: 'flex', justifyContent: 'center', gap: 10 }}>
              <Button variant="primary" onClick={() => onNavigate('download')}>前往下载游戏</Button>
              <Button onClick={() => onNavigate('settings')}>设置游戏目录</Button>
            </div>
          }
        />
      ) : (
        <section className="cd-card cd-home-hero" data-testid="home-hero-card">
          <div style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <Badge tone="info">{selected.loaderType.toUpperCase()}</Badge>
              <Badge>{`MC ${selected.minecraftVersion}`}</Badge>
              <Badge tone={isRunning ? 'info' : 'neutral'}>{isRunning ? '运行中' : '就绪'}</Badge>
            </div>
            <h2 className="cd-hero-title">{selected.versionName || selected.versionId}</h2>
            <p className="tabular" style={{ margin: 0, fontSize: 12.5, color: 'var(--ink-muted)' }}>
              最大内存 {settings.maxMemoryMb} MB · Java {settings.javaPath ? '已配置' : '待配置'}
            </p>
          </div>

          <div className="cd-hero-actions">
            <Button onClick={() => onOpenInstanceDetail(selected.versionId)}>实例详情</Button>
            <Button
              variant={isRunning ? 'danger' : 'primary'}
              size="lg"
              data-testid="home-launch-btn"
              disabled={starting || (!isRunning && blockers.length > 0)}
              onClick={() => void handleStartOrStop()}
            >
              {isRunning ? <Stop size={16} weight="fill" /> : <Play size={16} weight="fill" />}
              <span>{isRunning ? '停止游戏' : starting ? '准备中…' : '启动游戏'}</span>
            </Button>
          </div>
        </section>
      )}

      {firstBlocker && (
        <div className="cd-banner-warn" role="alert" data-testid="home-blocker-banner">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <Warning size={17} weight="bold" style={{ flexShrink: 0 }} />
            <span className="cd-truncate">
              <strong>{firstBlocker.label}：</strong>
              {firstBlocker.detail}
            </span>
          </div>
          <Button
            size="sm"
            onClick={() =>
              firstBlocker.id.startsWith('java')
                ? onNavigate('settings')
                : selected
                  ? onOpenInstanceDetail(selected.versionId)
                  : onNavigate('instances')
            }
          >
            <Wrench size={14} />
            <span>去修复</span>
          </Button>
        </div>
      )}

      {launchStatus.status === 'error' && launchStatus.lastError && (
        <section className="cd-card cd-card-compact" role="alert">
          <div className="cd-row">
            <div>
              <div style={{ fontWeight: 600, color: 'var(--danger)' }}>上次启动异常退出</div>
              <div className="mono" style={{ fontSize: 12, color: 'var(--ink-secondary)', marginTop: 2 }}>
                {launchStatus.lastError}
              </div>
            </div>
            {selected && (
              <Button size="sm" onClick={() => onOpenInstanceDetail(selected.versionId)}>
                查看日志与诊断
              </Button>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
