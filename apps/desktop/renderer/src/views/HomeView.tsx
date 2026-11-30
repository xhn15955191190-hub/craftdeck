import React, { useState } from 'react';
import { Play, Stop } from '@phosphor-icons/react';
import type { LauncherAccountCatalog } from '../../../../../src/desktop/launcherAccountSchemas.js';
import type { InstanceMetadata } from '../../../../../src/launcher/instanceMetadata.js';
import type {
  LauncherSettings,
  LauncherVersionInfo,
  MinecraftLauncherSnapshot
} from '../../../../../src/launcher/launcherSchemas.js';
import type {
  PreLaunchHealthCheckItem,
  PreLaunchHealthCheckResult
} from '../../../../../src/launcher/preLaunchHealthCheck.js';
import type { CraftDeckApi, NavTabId } from '../api/launcherApi.js';
import { Button, Dot, EmptyState, type Tone } from '../components/UiPrimitives.js';
import { formatClock, formatLastPlayed, formatMb, loaderLabel } from '../format.js';

type ReadinessCell = {
  key: string;
  label: string;
  value: string;
  note: string;
  tone: Tone;
  fix?: { label: string; onClick: () => void };
};

function worst(items: PreLaunchHealthCheckItem[]): PreLaunchHealthCheckItem | undefined {
  return items.find((i) => i.severity === 'error') ?? items.find((i) => i.severity === 'warning');
}

function toneOf(item: PreLaunchHealthCheckItem | undefined): Tone {
  if (!item) return 'accent';
  return item.severity === 'error' ? 'negative' : item.severity === 'warning' ? 'warning' : 'accent';
}

export function HomeView({
  api,
  settings,
  instances,
  launchStatus,
  healthCheck,
  accounts,
  metadata = {},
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
  accounts?: LauncherAccountCatalog | null;
  metadata?: Record<string, InstanceMetadata>;
  onSelectInstance: (versionId: string) => Promise<void>;
  onNavigate: (tab: NavTabId) => void;
  onOpenInstanceDetail: (versionId: string) => void;
  onNotify: (msg: string) => void;
  onRefresh: () => Promise<void>;
}) {
  const [starting, setStarting] = useState(false);

  const selected = instances.find((item) => item.versionId === settings.selectedVersionId) ?? instances[0];
  const isRunning = launchStatus.status === 'running';

  if (!selected) {
    return (
      <div className="cd-view" data-testid="view-home">
        <div className="cd-title-row">
          <div>
            <h1 className="cd-title">开始</h1>
            <p className="cd-subline">游戏目录里还没有可以启动的实例。</p>
          </div>
        </div>
        <EmptyState
          title="安装第一个游戏版本"
          description="选择 Minecraft 版本和加载器，CraftDeck 会自动下载游戏、依赖库和合适的 Java。"
          action={
            <div className="cd-actions">
              <Button variant="primary" onClick={() => onNavigate('download')}>前往下载</Button>
              <Button onClick={() => onNavigate('settings')}>使用已有游戏目录</Button>
            </div>
          }
        />
      </div>
    );
  }

  const meta = metadata[selected.versionId];
  const items = healthCheck?.items ?? [];
  const javaItems = items.filter((i) => i.id === 'java_exists' || i.id === 'java_version');
  const fileItems = items.filter((i) => i.id === 'version_jar' || i.id === 'libraries' || i.id === 'assets');
  const jvmItems = items.filter((i) => i.id === 'jvm_args' || i.id === 'data_writable' || i.id === 'logs_writable');
  const missingCount = selected.missing.length;

  const activeAccount = accounts?.activeAccountId
    ? accounts.accounts.find((a) => a.id === accounts.activeAccountId)
    : undefined;
  const maxMemory = meta?.customMaxMemoryMb ?? settings.maxMemoryMb;
  const javaWorst = worst(javaItems);
  const fileWorst = worst(fileItems);
  const jvmWorst = worst(jvmItems);

  const cells: ReadinessCell[] = [
    {
      key: 'java',
      label: 'Java',
      value: javaWorst?.severity === 'error' ? '不可用' : settings.javaPath || meta?.customJavaPath ? '已就绪' : '未设置',
      note: javaWorst ? javaWorst.detail : '版本满足当前实例要求',
      tone: settings.javaPath ? toneOf(javaWorst) : 'warning',
      fix: javaWorst?.severity === 'error' || !settings.javaPath
        ? { label: '选择 Java', onClick: () => onNavigate('settings') }
        : undefined
    },
    {
      key: 'files',
      label: '游戏文件',
      value: missingCount > 0 ? `缺少 ${missingCount} 个` : fileWorst?.severity === 'error' ? '不完整' : '完整',
      note: missingCount > 0 || fileWorst ? '依赖库或资源文件缺失' : '本体、依赖库与资源均已校验',
      tone: missingCount > 0 ? 'negative' : toneOf(fileWorst),
      fix: missingCount > 0 || fileWorst?.severity === 'error'
        ? { label: '补全文件', onClick: () => onOpenInstanceDetail(selected.versionId) }
        : undefined
    },
    {
      key: 'account',
      label: '账号',
      value: activeAccount?.profile.name ?? settings.playerName,
      note: activeAccount
        ? activeAccount.provider === 'microsoft' ? '微软正版' : activeAccount.provider === 'authlib' ? activeAccount.serverName ?? '外置登录' : '离线模式'
        : '离线模式',
      tone: activeAccount?.status === 'needs_login' ? 'warning' : 'accent'
    },
    {
      key: 'memory',
      label: '内存上限',
      value: formatMb(maxMemory),
      note: jvmWorst ? jvmWorst.detail : meta?.customMaxMemoryMb ? '实例单独设置' : '沿用全局设置',
      tone: toneOf(jvmWorst)
    }
  ];

  const blocked = cells.some((c) => c.tone === 'negative');
  const blockerCount = cells.filter((c) => c.tone === 'negative').length;
  const others = instances
    .filter((i) => i.versionId !== selected.versionId)
    .sort((a, b) => (metadata[b.versionId]?.lastPlayedAt ?? '').localeCompare(metadata[a.versionId]?.lastPlayedAt ?? ''))
    .slice(0, 4);

  async function handleLaunch() {
    if (isRunning) {
      await api.launcher.stop();
      onNotify('已请求结束游戏进程');
      await onRefresh();
      return;
    }
    setStarting(true);
    try {
      const res = await api.launcher.start({
        minecraftRoot: settings.minecraftRoot,
        javaPath: settings.javaPath,
        versionId: selected.versionId
      });
      onNotify(res.started ? `正在启动 ${selected.versionName || selected.versionId}` : res.reason || '没有启动成功，请检查 Java 和游戏文件');
      await onRefresh();
    } catch (error) {
      onNotify(error instanceof Error ? error.message : '启动失败');
    } finally {
      setStarting(false);
    }
  }

  const finding = isRunning
    ? `游戏运行中，${formatClock(launchStatus.startedAt)} 启动`
    : blocked
      ? `有 ${blockerCount} 项需要处理后才能启动`
      : '启动前检查已全部通过';

  return (
    <div className="cd-view" data-testid="view-home">
      <div className="cd-title-row">
        <div>
          <h1 className="cd-title truncate">{selected.versionName || selected.versionId}</h1>
          <p className="cd-subline num">
            {loaderLabel(selected.loaderType)} · Minecraft {selected.minecraftVersion} · 上次游玩 {formatLastPlayed(meta?.lastPlayedAt)}
          </p>
        </div>
        <div className="cd-actions">
          <select
            className="cd-select cd-hide-narrow"
            style={{ width: 180, height: 40 }}
            aria-label="切换实例"
            value={selected.versionId}
            onChange={(e) => void onSelectInstance(e.target.value)}
          >
            {instances.map((item) => (
              <option key={item.versionId} value={item.versionId}>
                {item.versionName || item.versionId}
              </option>
            ))}
          </select>
          <Button
            variant={isRunning ? 'secondary' : 'accent'}
            size="lg"
            data-testid="home-launch-btn"
            disabled={starting || (!isRunning && blocked)}
            onClick={() => void handleLaunch()}
            style={{ minWidth: 132 }}
          >
            {isRunning ? <Stop size={16} weight="fill" /> : <Play size={16} weight="fill" />}
            <span>{isRunning ? '结束游戏' : starting ? '准备中…' : '启动游戏'}</span>
          </Button>
        </div>
      </div>

      <section aria-labelledby="readiness-title" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="cd-panel-head" style={{ margin: 0 }}>
          <h2 className="cd-section-title" id="readiness-title">启动前检查</h2>
          <span className={blocked ? '' : 'muted'} style={blocked ? { color: 'var(--negative)' } : undefined}>{finding}</span>
        </div>
        <div className="cd-strip" style={{ gridTemplateColumns: 'repeat(4, minmax(0, 1fr))' }} data-testid="home-readiness">
          {cells.map((cell) => (
            <div key={cell.key}>
              <div className="cd-strip-label" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Dot tone={cell.tone} />
                {cell.label}
              </div>
              <div className="cd-strip-value truncate" style={cell.tone === 'negative' ? { color: 'var(--negative)' } : undefined}>
                {cell.value}
              </div>
              <div className="cd-strip-note truncate" title={cell.note}>{cell.note}</div>
              {cell.fix && (
                <button type="button" className="cd-text-action" style={{ marginTop: 8 }} onClick={cell.fix.onClick}>
                  {cell.fix.label}
                </button>
              )}
            </div>
          ))}
        </div>
      </section>

      <div className="cd-grid-wide cd-grid-2--stretch">
        <section className="cd-panel" aria-labelledby="others-title">
          <div className="cd-panel-head">
            <h2 className="cd-section-title" id="others-title">其他实例</h2>
            <button type="button" className="cd-text-action" onClick={() => onNavigate('instances')}>
              全部 {instances.length} 个
            </button>
          </div>
          {others.length === 0 ? (
            <p className="cd-empty" style={{ margin: 0 }}>只有这一个实例。可以在下载页再装一个版本。</p>
          ) : (
            <div className="cd-rows">
              {others.map((item) => (
                <div className="cd-row" key={item.versionId}>
                  <div style={{ minWidth: 0 }}>
                    <div className="cd-cell-title truncate">{item.versionName || item.versionId}</div>
                    <div className="cd-cell-sub num">
                      {loaderLabel(item.loaderType)} · {item.minecraftVersion}
                      {item.missing.length > 0 && <span style={{ color: 'var(--negative)' }}> · 缺少 {item.missing.length} 个文件</span>}
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 16, flex: 'none' }}>
                    <span className="num faint">{formatLastPlayed(metadata[item.versionId]?.lastPlayedAt)}</span>
                    <button type="button" className="cd-text-action" onClick={() => void onSelectInstance(item.versionId)}>
                      切换
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="cd-panel" aria-labelledby="process-title" style={{ display: 'flex', flexDirection: 'column' }}>
          <div className="cd-panel-head">
            <h2 className="cd-section-title" id="process-title">游戏进程</h2>
            <span className={`cd-pill ${isRunning ? 'cd-pill--accent' : launchStatus.status === 'error' ? 'cd-pill--negative' : ''}`}>
              {isRunning ? '运行中' : launchStatus.status === 'error' ? '异常退出' : '未运行'}
            </span>
          </div>
          {isRunning || launchStatus.status === 'error' ? (
            <dl style={{ margin: 0 }}>
              <div className="cd-kv"><dt>实例</dt><dd className="truncate">{launchStatus.versionId ?? '—'}</dd></div>
              <div className="cd-kv"><dt>进程 ID</dt><dd>{launchStatus.pid ?? '—'}</dd></div>
              <div className="cd-kv"><dt>启动时间</dt><dd>{formatClock(launchStatus.startedAt)}</dd></div>
              <div className="cd-kv">
                <dt>{isRunning ? '状态' : '退出原因'}</dt>
                <dd style={launchStatus.status === 'error' ? { color: 'var(--negative)' } : undefined}>
                  {isRunning ? '运行中' : launchStatus.lastError ?? (launchStatus.exitCode != null ? `退出代码 ${launchStatus.exitCode}` : '未知')}
                </dd>
              </div>
            </dl>
          ) : (
            <p className="cd-subline" style={{ margin: 0 }}>
              游戏没有在运行。启动后这里会显示进程信息；如果游戏闪退，原因也会出现在这里。
            </p>
          )}
          <div className="cd-actions" style={{ marginTop: 'auto', paddingTop: 16 }}>
            <Button size="sm" onClick={() => onOpenInstanceDetail(selected.versionId)}>日志与诊断</Button>
            <Button size="sm" variant="ghost" onClick={() => void api.launcher.openInstanceGameDirectory({ minecraftRoot: settings.minecraftRoot, versionId: selected.versionId })}>
              打开游戏目录
            </Button>
          </div>
        </section>
      </div>
    </div>
  );
}
