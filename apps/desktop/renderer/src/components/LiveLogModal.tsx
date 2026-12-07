import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Copy, MagnifyingGlass, TerminalWindow, Trash, X } from '@phosphor-icons/react';
import type { MinecraftLauncherSnapshot } from '../../../../../src/launcher/launcherSchemas.js';
import type { LiveProcessMetrics } from '../../../../../src/launcher/processMetrics.js';
import type { CraftDeckApi } from '../api/launcherApi.js';
import { formatPlaytime } from '../format.js';
import { Badge, Button } from './UiPrimitives.js';

type LogLevel = 'all' | 'info' | 'warn' | 'error';

function classifyLine(line: string): 'error' | 'warn' | 'info' {
  if (/\/ERROR\]|\/FATAL\]|\bException\b|\bCaused by:|Error:/i.test(line)) return 'error';
  if (/\/WARN\]|\bWARNING\b/i.test(line)) return 'warn';
  return 'info';
}

export function LiveLogModal({
  open,
  onClose,
  api,
  launchStatus,
  onNotify
}: {
  open: boolean;
  onClose: () => void;
  api: CraftDeckApi;
  launchStatus: MinecraftLauncherSnapshot;
  onNotify: (msg: string) => void;
}) {
  const [lines, setLines] = useState<string[]>([]);
  const [level, setLevel] = useState<LogLevel>('all');
  const [query, setQuery] = useState('');
  const [autoScroll, setAutoScroll] = useState(true);
  const [procStats, setProcStats] = useState<LiveProcessMetrics | null>(null);
  const preRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    if (!open || launchStatus.status !== 'running' || !api.launcher.processStats) {
      setProcStats(null);
      return;
    }
    let live = true;
    const poll = () => {
      void api.launcher.processStats?.()
        .then((stats) => { if (live) setProcStats(stats); })
        .catch(() => undefined);
    };
    poll();
    const timer = setInterval(poll, 4_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [open, api, launchStatus.status, launchStatus.pid]);

  useEffect(() => {
    if (!open) return;
    let live = true;
    void api.launcher.getLiveLogs?.().then((buf) => {
      if (live) setLines(buf);
    }).catch(() => undefined);
    const off = api.launcher.onLogLine?.((line) => {
      setLines((prev) => {
        const next = prev.length >= 1500 ? [...prev.slice(-1400), line] : [...prev, line];
        return next;
      });
    });
    return () => {
      live = false;
      off?.();
    };
  }, [open, api]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const counts = useMemo(() => {
    let warn = 0;
    let error = 0;
    for (const line of lines) {
      const cls = classifyLine(line);
      if (cls === 'error') error += 1;
      else if (cls === 'warn') warn += 1;
    }
    return { total: lines.length, warn, error };
  }, [lines]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return lines.filter((line) => {
      if (level !== 'all' && classifyLine(line) !== level) return false;
      if (q && !line.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [lines, level, query]);

  useEffect(() => {
    if (!open || !autoScroll || !preRef.current) return;
    preRef.current.scrollTop = preRef.current.scrollHeight;
  }, [filtered, open, autoScroll]);

  if (!open) return null;

  async function copyErrorsOrVisible() {
    const errorLines = lines.filter((l) => classifyLine(l) === 'error');
    const text = (errorLines.length > 0 ? errorLines : filtered).slice(-200).join('\n');
    if (!text) {
      onNotify('当前没有可复制的日志');
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      onNotify(errorLines.length > 0 ? `已复制 ${Math.min(errorLines.length, 200)} 条报错日志` : '已复制当前显示日志');
    } catch {
      onNotify('复制失败，请手动选中复制');
    }
  }

  const isRunning = launchStatus.status === 'running';

  return (
    <div
      className="cd-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label="实时运行日志"
      data-testid="live-log-modal"
      onClick={onClose}
    >
      <div className="cd-lightbox-inner" style={{ width: 'min(920px, 94vw)', maxHeight: '86vh' }} onClick={(e) => e.stopPropagation()}>
        <div className="cd-lightbox-bar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <TerminalWindow size={16} />
            <strong>实时运行日志</strong>
            <Badge tone={isRunning ? 'accent' : 'neutral'}>{isRunning ? '游戏运行中' : '未在运行'}</Badge>
            {isRunning && procStats?.memoryMb && (
              <Badge>{(procStats.memoryMb / 1024).toFixed(2)} GB RAM</Badge>
            )}
            {isRunning && procStats?.uptimeSeconds !== undefined && (
              <Badge>{formatPlaytime(procStats.uptimeSeconds) || '< 1 分钟'}</Badge>
            )}
            {counts.error > 0 && <Badge tone="negative">错误 {counts.error}</Badge>}
            {counts.warn > 0 && <Badge tone="warning">警告 {counts.warn}</Badge>}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Button size="sm" variant="ghost" onClick={() => setAutoScroll((v) => !v)}>
              {autoScroll ? '自动滚动：开' : '自动滚动：关'}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void copyErrorsOrVisible()}>
              <Copy size={13} /> 复制报错
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setLines([])}>
              <Trash size={13} /> 清空
            </Button>
            <Button size="sm" aria-label="关闭日志窗口" onClick={onClose}>
              <X size={14} />
            </Button>
          </div>
        </div>

        <div className="cd-filter-row" style={{ gap: 8 }}>
          <div className="cd-chip-row" role="group" aria-label="日志级别筛选">
            {(
              [
                ['all', `全部 ${counts.total}`],
                ['info', 'INFO'],
                ['warn', `WARN ${counts.warn}`],
                ['error', `ERROR ${counts.error}`]
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={`cd-chip ${level === id ? 'is-active' : ''}`}
                aria-pressed={level === id}
                onClick={() => setLevel(id)}
              >
                {label}
              </button>
            ))}
          </div>
          <label className="cd-search" style={{ width: 240 }}>
            <MagnifyingGlass size={14} />
            <input
              className="cd-input"
              aria-label="过滤实时日志"
              placeholder="筛选关键词…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
        </div>

        <pre ref={preRef} className="cd-log" style={{ height: '56vh', maxHeight: '56vh', margin: 0 }}>
          {filtered.length > 0
            ? filtered.join('\n')
            : isRunning
              ? '等待 Minecraft 输出日志…'
              : '本次会话尚无实时输出。启动游戏后将在此实时流式显示日志。'}
        </pre>
      </div>
    </div>
  );
}
