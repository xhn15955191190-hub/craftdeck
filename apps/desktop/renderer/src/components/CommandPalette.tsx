import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Cube,
  DownloadSimple,
  FolderOpen,
  GearSix,
  MagnifyingGlass,
  Play,
  Star,
  Stop,
  UserCircle
} from '@phosphor-icons/react';
import type { InstanceMetadata } from '../../../../../src/launcher/instanceMetadata.js';
import type { LauncherVersionInfo, MinecraftLauncherSnapshot } from '../../../../../src/launcher/launcherSchemas.js';
import type { NavTabId } from '../api/launcherApi.js';
import { loaderLabel } from '../format.js';
import type { SearchKind } from '../views/DownloadView.js';

type PaletteCommand = {
  id: string;
  group: '实例' | '快捷操作' | '导航与下载';
  title: string;
  subtitle?: string;
  keywords: string;
  icon: React.ReactNode;
  run: () => void;
};

export function CommandPalette({
  open,
  onClose,
  instances,
  metadata,
  selectedVersionId,
  launchStatus,
  onSelectInstance,
  onOpenInstanceDetail,
  onLaunchOrStop,
  onOpenGameDir,
  onOpenLiveLogs,
  onNavigate,
  onJumpDownload,
  onOpenAccountDrawer
}: {
  open: boolean;
  onClose: () => void;
  instances: LauncherVersionInfo[];
  metadata: Record<string, InstanceMetadata>;
  selectedVersionId?: string;
  launchStatus: MinecraftLauncherSnapshot;
  onSelectInstance: (versionId: string) => void;
  onOpenInstanceDetail: (versionId: string) => void;
  onLaunchOrStop: () => void;
  onOpenGameDir: () => void;
  onOpenLiveLogs?: () => void;
  onNavigate: (tab: NavTabId) => void;
  onJumpDownload: (tab: 'game' | 'content', kind?: SearchKind) => void;
  onOpenAccountDrawer: () => void;
}) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIndex(0);
    const id = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(id);
  }, [open]);

  const isRunning = launchStatus.status === 'running';
  const currentInst = instances.find((i) => i.versionId === selectedVersionId) ?? instances[0];
  const currentName = currentInst
    ? (metadata[currentInst.versionId]?.displayName?.trim() || currentInst.versionName || currentInst.versionId)
    : '';

  const commands = useMemo<PaletteCommand[]>(() => {
    const list: PaletteCommand[] = [];

    if (currentInst) {
      list.push({
        id: 'action-launch',
        group: '快捷操作',
        title: isRunning ? '结束运行中的游戏' : `启动 ${currentName}`,
        subtitle: `${loaderLabel(currentInst.loaderType)} · ${currentInst.minecraftVersion}`,
        keywords: `launch start stop 启动 结束 运行 ${currentName} ${currentInst.versionId}`,
        icon: isRunning ? <Stop size={15} weight="fill" /> : <Play size={15} weight="fill" />,
        run: onLaunchOrStop
      });
      list.push({
        id: 'action-dir',
        group: '快捷操作',
        title: `打开 ${currentName} 游戏目录`,
        subtitle: '在资源管理器中查看 mods、saves 与 config',
        keywords: `folder dir open 目录 文件夹 ${currentName}`,
        icon: <FolderOpen size={15} />,
        run: onOpenGameDir
      });
    }

    list.push(
      {
        id: 'nav-download-game',
        group: '导航与下载',
        title: '新建游戏实例（下载游戏版本）',
        subtitle: '支持原版、Fabric、Forge、NeoForge 与 Quilt',
        keywords: 'download game version install 下载 安装 新建 版本',
        icon: <DownloadSimple size={15} />,
        run: () => onJumpDownload('game')
      },
      {
        id: 'nav-download-mod',
        group: '导航与下载',
        title: '搜索并下载模组',
        subtitle: 'Modrinth / CurseForge 双源与中文汉化',
        keywords: 'mod 模组 下载 搜索 modrinth curseforge',
        icon: <DownloadSimple size={15} />,
        run: () => onJumpDownload('content', 'mod')
      },
      {
        id: 'nav-download-modpack',
        group: '导航与下载',
        title: '搜索并下载整合包',
        subtitle: '一键安装为独立隔离实例',
        keywords: 'modpack pack 整合包 下载',
        icon: <DownloadSimple size={15} />,
        run: () => onJumpDownload('content', 'modpack')
      },
      {
        id: 'nav-download-shader',
        group: '导航与下载',
        title: '搜索并下载光影',
        keywords: 'shader 光影 下载',
        icon: <DownloadSimple size={15} />,
        run: () => onJumpDownload('content', 'shader')
      },
      {
        id: 'nav-download-rp',
        group: '导航与下载',
        title: '搜索并下载材质包',
        keywords: 'resourcepack texture 材质包 资源包 下载',
        icon: <DownloadSimple size={15} />,
        run: () => onJumpDownload('content', 'resourcepack')
      },
      {
        id: 'nav-download-dp',
        group: '导航与下载',
        title: '搜索并下载数据包',
        subtitle: '一键安装到指定世界存档',
        keywords: 'datapack 数据包 世界 下载',
        icon: <DownloadSimple size={15} />,
        run: () => onJumpDownload('content', 'datapack')
      },
      ...(onOpenLiveLogs ? [{
        id: 'action-live-logs',
        group: '快捷操作' as const,
        title: '打开实时运行日志窗口',
        subtitle: '按级别过滤游戏输出与报错',
        keywords: 'log console live 实时 日志 报错 控制台',
        icon: <Play size={15} />,
        run: onOpenLiveLogs
      }] : []),
      {
        id: 'action-account',
        group: '快捷操作',
        title: '管理与切换游戏账号',
        subtitle: '离线账号、微软正版与外置登录',
        keywords: 'account login 账号 登录 切换',
        icon: <UserCircle size={15} />,
        run: onOpenAccountDrawer
      },
      {
        id: 'nav-settings',
        group: '导航与下载',
        title: '打开设置',
        subtitle: '游戏目录、版本隔离、Java、内存与下载源',
        keywords: 'settings config 设置 版本隔离 java 内存 下载源',
        icon: <GearSix size={15} />,
        run: () => onNavigate('settings')
      }
    );

    const sortedInstances = [...instances].sort((a, b) => {
      const favDiff = Number(Boolean(metadata[b.versionId]?.favorite)) - Number(Boolean(metadata[a.versionId]?.favorite));
      if (favDiff !== 0) return favDiff;
      if (a.versionId === selectedVersionId) return -1;
      if (b.versionId === selectedVersionId) return 1;
      return (metadata[b.versionId]?.lastPlayedAt ?? '').localeCompare(metadata[a.versionId]?.lastPlayedAt ?? '');
    });

    for (const inst of sortedInstances) {
      const meta = metadata[inst.versionId];
      const name = meta?.displayName?.trim() || inst.versionName || inst.versionId;
      const fav = Boolean(meta?.favorite);
      list.push({
        id: `inst-switch-${inst.versionId}`,
        group: '实例',
        title: `切换到 ${name}`,
        subtitle: `${loaderLabel(inst.loaderType)} · Minecraft ${inst.minecraftVersion}${meta?.notes ? ` · ${meta.notes}` : ''}`,
        keywords: `instance switch 切换 实例 ${name} ${inst.versionId} ${inst.minecraftVersion} ${inst.loaderType} ${meta?.notes ?? ''}`,
        icon: fav ? <Star size={15} weight="fill" style={{ color: 'var(--accent)' }} /> : <Cube size={15} />,
        run: () => onSelectInstance(inst.versionId)
      });
      list.push({
        id: `inst-manage-${inst.versionId}`,
        group: '实例',
        title: `管理 ${name}（模组 / 存档 / 诊断）`,
        subtitle: `${loaderLabel(inst.loaderType)} · Minecraft ${inst.minecraftVersion}`,
        keywords: `manage detail mods saves config 管理 模组 存档 配置 ${name} ${inst.versionId}`,
        icon: <Cube size={15} />,
        run: () => onOpenInstanceDetail(inst.versionId)
      });
    }

    return list;
  }, [
    currentInst,
    currentName,
    instances,
    isRunning,
    metadata,
    onJumpDownload,
    onLaunchOrStop,
    onNavigate,
    onOpenAccountDrawer,
    onOpenGameDir,
    onOpenInstanceDetail,
    onSelectInstance,
    selectedVersionId
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands.slice(0, 12);
    const terms = q.split(/\s+/).filter(Boolean);
    return commands
      .filter((cmd) => {
        const hay = `${cmd.title} ${cmd.subtitle ?? ''} ${cmd.keywords}`.toLowerCase();
        return terms.every((t) => hay.includes(t));
      })
      .slice(0, 16);
  }, [commands, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  if (!open) return null;

  const execute = (cmd: PaletteCommand | undefined) => {
    if (!cmd) return;
    onClose();
    cmd.run();
  };

  return (
    <div
      className="cd-cmd-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="快捷命令面板"
      data-testid="command-palette"
      onClick={onClose}
    >
      <div className="cd-cmd-panel" onClick={(e) => e.stopPropagation()}>
        <div className="cd-cmd-head">
          <MagnifyingGlass size={16} className="muted" />
          <input
            ref={inputRef}
            className="cd-cmd-input"
            placeholder="搜索实例、启动游戏、下载模组或跳转设置…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                onClose();
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setActiveIndex((i) => (filtered.length ? (i + 1) % filtered.length : 0));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setActiveIndex((i) => (filtered.length ? (i - 1 + filtered.length) % filtered.length : 0));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                execute(filtered[activeIndex]);
              }
            }}
          />
          <kbd className="cd-kbd">Esc</kbd>
        </div>

        <div className="cd-cmd-list" role="listbox">
          {filtered.length === 0 ? (
            <div className="cd-cmd-empty">没有匹配的快捷指令或实例</div>
          ) : (
            filtered.map((cmd, idx) => (
              <button
                key={cmd.id}
                type="button"
                role="option"
                aria-selected={idx === activeIndex}
                className={`cd-cmd-item ${idx === activeIndex ? 'is-active' : ''}`}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => execute(cmd)}
              >
                <span className="cd-cmd-icon">{cmd.icon}</span>
                <span className="cd-cmd-text">
                  <span className="cd-cmd-title truncate">{cmd.title}</span>
                  {cmd.subtitle && <span className="cd-cmd-sub truncate">{cmd.subtitle}</span>}
                </span>
                <span className="cd-cmd-group">{cmd.group}</span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
