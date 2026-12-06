const LOADER_LABELS: Record<string, string> = {
  vanilla: '原版',
  fabric: 'Fabric',
  forge: 'Forge',
  neoforge: 'NeoForge',
  quilt: 'Quilt',
  unknown: '未知'
};

export function loaderLabel(loader: string | undefined): string {
  return LOADER_LABELS[loader ?? 'unknown'] ?? loader ?? '未知';
}

export function formatMb(mb: number): string {
  return `${mb.toLocaleString('en-US')} MB`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024)).toLocaleString('en-US')} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function formatCount(value: number): string {
  return value.toLocaleString('en-US');
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** "今天 14:20", "昨天 21:05", "3 天前", or an ISO date for anything older than a week. */
export function formatLastPlayed(iso: string | undefined, now: Date = new Date()): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dayMs = 24 * 60 * 60 * 1000;
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (date.getTime() >= startOfToday) return `今天 ${time}`;
  if (date.getTime() >= startOfToday - dayMs) return `昨天 ${time}`;
  const days = Math.floor((startOfToday - date.getTime()) / dayMs) + 1;
  if (days <= 7) return `${days} 天前`;
  return formatIsoDate(iso);
}

export function formatIsoDate(iso: string | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function formatClock(iso: string | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatPlaytime(seconds: number | undefined): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return '< 1 分钟';
  const totalMinutes = Math.round(seconds / 60);
  if (totalMinutes < 60) return `${totalMinutes} 分钟`;
  const hours = seconds / 3600;
  return hours >= 100 ? `${Math.round(hours)} 小时` : `${hours.toFixed(1)} 小时`;
}

export function shortPath(value: string, keep = 2): string {
  if (!value) return '';
  const parts = value.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= keep + 1) return value;
  return `…\\${parts.slice(-keep).join('\\')}`;
}

/**
 * Convert an arbitrary display/pack name (including pure CJK names) into a
 * valid, collision-safe ASCII instance folder ID that passes launcherInstanceIdSchema.
 */
export function sanitizeInstanceId(raw: string, fallback = 'modpack'): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 48);
  if (cleaned && cleaned !== '.' && cleaned !== '..') return cleaned;
  const safeFallback = fallback
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 48);
  return safeFallback && safeFallback !== '.' && safeFallback !== '..'
    ? safeFallback
    : `modpack-${Date.now().toString(36).slice(-4)}`;
}

export function formatGameMode(gameType?: number, hardcore?: boolean): string {
  if (hardcore) return '极限';
  if (gameType === 0) return '生存';
  if (gameType === 1) return '创造';
  if (gameType === 2) return '冒险';
  if (gameType === 3) return '旁观';
  return '';
}

export function supportsQuickPlayWorld(minecraftVersion?: string): boolean {
  if (!minecraftVersion) return false;
  const id = minecraftVersion.trim();
  const rel = /^(\d+)\.(\d+)/.exec(id);
  if (rel) {
    const major = Number(rel[1]);
    const minor = Number(rel[2]);
    return major > 1 || (major === 1 && minor >= 20);
  }
  const snap = /^(\d{2})w(\d{2})[a-z]?$/i.exec(id);
  if (snap) {
    const year = Number(snap[1]);
    const week = Number(snap[2]);
    return year > 23 || (year === 23 && week >= 14);
  }
  return false;
}
