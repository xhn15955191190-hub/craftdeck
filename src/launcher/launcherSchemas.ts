import { z } from 'zod';
import { migrateDownloadSourceMode, downloadSourceModes } from './installation/downloadSourcePolicy.js';

export const launcherSettingsSchema = z.preprocess((raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const obj = { ...(raw as Record<string, unknown>) };
  const mode = migrateDownloadSourceMode(obj);
  delete obj.mirrorAcceleration;
  obj.downloadSourceMode = mode;
  // P2: only boolean true enables proxies / multiplayer; malformed values fall back safely.
  obj.allowTemurinGithubProxies = obj.allowTemurinGithubProxies === true;
  obj.enableMultiplayer = obj.enableMultiplayer === true;
  obj.autoApplyOptionsTemplate = obj.autoApplyOptionsTemplate === true;
  obj.autoCheckUpdates = obj.autoCheckUpdates !== false;
  obj.defaultChineseForNewInstances = obj.defaultChineseForNewInstances !== false;
  if (obj.theme !== 'light' && obj.theme !== 'dark' && obj.theme !== 'system') {
    obj.theme = 'light';
  }
  if (obj.afterLaunchAction !== 'keep' && obj.afterLaunchAction !== 'minimize' && obj.afterLaunchAction !== 'tray') {
    obj.afterLaunchAction = 'keep';
  }
  if (obj.versionIsolationMode !== 'all' && obj.versionIsolationMode !== 'modded' && obj.versionIsolationMode !== 'off') {
    obj.versionIsolationMode = 'all';
  }
  return obj;
}, z.object({
  downloadSourceMode: z.enum(downloadSourceModes).default('auto'),
  /** Opt-in only: Temurin GitHub third-party proxies (ghfast/ghproxy). Default off. */
  allowTemurinGithubProxies: z.boolean().default(false),
  /** Opt-in only: Built-in Terracotta multiplayer workspace. Default off. */
  enableMultiplayer: z.boolean().default(false),
  autoApplyOptionsTemplate: z.boolean().default(false),
  autoCheckUpdates: z.boolean().default(true),
  defaultChineseForNewInstances: z.boolean().default(true),
  theme: z.enum(['system', 'light', 'dark']).default('light'),
  afterLaunchAction: z.enum(['keep', 'minimize', 'tray']).default('keep'),
  versionIsolationMode: z.enum(['all', 'modded', 'off']).default('all'),
  minecraftRoot: z.string().max(1024).default(''),
  javaPath: z.string().max(1024).default(''),
  playerName: z.string().min(1).max(64).default('Player'),
  maxMemoryMb: z.coerce.number().int().min(512).max(65536).default(4096),
  minMemoryMb: z.coerce.number().int().min(256).max(65536).default(512),
  extraJvmArgs: z.string().max(4096).default(''),
  gameWindowWidth: z.coerce.number().int().min(320).max(7680).default(854),
  gameWindowHeight: z.coerce.number().int().min(240).max(4320).default(480),
  selectedVersionId: z.string().max(256).default(''),
  authMode: z.enum(['offline', 'microsoft', 'authlib']).default('offline'),
  voiceSignalingUrl: z.string().max(512).refine(
    (v) => v === '' || /^wss:\/\/[^\s"'<>]+$/i.test(v.trim()),
    '语音信令地址必须以 wss:// 开头'
  ).default(''),
  voiceTurnUrl: z.string().max(512).refine(
    (v) => v === '' || /^(turns?|stuns?):[^\s"'<>]+$/i.test(v.trim()),
    'TURN/STUN 地址必须以 turn: / turns: / stun: 开头'
  ).default(''),
  voiceTurnUsername: z.string().max(128).default(''),
  voiceTurnCredential: z.string().max(256).default(''),
  voiceMuteHotkey: z.string().max(48).default('CommandOrControl+Shift+M'),
  httpProxyUrl: z.string().max(256).refine(
    (v) => {
      const trimmed = v.trim();
      if (!trimmed) return true;
      if (!/^(https?|socks5):\/\/[^\s"'<>]+$/i.test(trimmed)) return false;
      try {
        const parsed = new URL(trimmed);
        return (
          Boolean(parsed.hostname)
          && !parsed.username
          && !parsed.password
          && !parsed.search
          && !parsed.hash
          && (parsed.pathname === '' || parsed.pathname === '/')
        );
      } catch {
        return false;
      }
    },
    '代理地址格式无效，仅支持 http://、https:// 或 socks5://（不含用户名密码，例如 http://127.0.0.1:7890）'
  ).default(''),
  contentMirrorUrl: z.string().max(256).refine(
    (v) => {
      const trimmed = v.trim();
      if (!trimmed) return true;
      if (!/^https:\/\/[^\s"'<>]+$/i.test(trimmed)) return false;
      try {
        const parsed = new URL(trimmed);
        return (
          parsed.protocol === 'https:'
          && Boolean(parsed.hostname)
          && !parsed.username
          && !parsed.password
          && !parsed.search
          && !parsed.hash
          && (!parsed.port || parsed.port === '443')
        );
      } catch {
        return false;
      }
    },
    '自定义模组镜像地址必须为有效的 HTTPS 域名（不含账号密码或查询参数）'
  ).default('')
}));

export type LauncherSettings = Omit<
  z.infer<typeof launcherSettingsSchema>,
  | 'downloadSourceMode'
  | 'allowTemurinGithubProxies'
  | 'enableMultiplayer'
  | 'autoApplyOptionsTemplate'
  | 'autoCheckUpdates'
  | 'defaultChineseForNewInstances'
  | 'theme'
  | 'afterLaunchAction'
  | 'versionIsolationMode'
  | 'voiceSignalingUrl'
  | 'voiceTurnUrl'
  | 'voiceTurnUsername'
  | 'voiceTurnCredential'
  | 'voiceMuteHotkey'
  | 'httpProxyUrl'
  | 'contentMirrorUrl'
> & {
  downloadSourceMode?: 'auto' | 'bmclapi' | 'official';
  allowTemurinGithubProxies?: boolean;
  enableMultiplayer?: boolean;
  autoApplyOptionsTemplate?: boolean;
  autoCheckUpdates?: boolean;
  defaultChineseForNewInstances?: boolean;
  theme?: 'system' | 'light' | 'dark';
  afterLaunchAction?: 'keep' | 'minimize' | 'tray';
  versionIsolationMode?: 'all' | 'modded' | 'off';
  voiceSignalingUrl?: string;
  voiceTurnUrl?: string;
  voiceTurnUsername?: string;
  voiceTurnCredential?: string;
  voiceMuteHotkey?: string;
  httpProxyUrl?: string;
  contentMirrorUrl?: string;
};

export const supportedLoaderTypes = ['vanilla', 'forge', 'fabric', 'quilt', 'neoforge', 'unknown'] as const;
export type MinecraftLoaderType = (typeof supportedLoaderTypes)[number];

export type ParsedMinecraftLibrary = {
  name: string;
  path: string;
  download?: MinecraftDownloadDescriptor;
  classifiers?: Record<string, MinecraftDownloadDescriptor>;
  natives?: Record<string, string>;
  /** Native-only old-format classifiers have no Java classpath artifact. */
  classpath?: boolean;
  extract?: { exclude?: string[] };
};

export type MinecraftDownloadDescriptor = {
  path?: string;
  url?: string;
  sha1?: string;
  size?: number;
};

export type ParsedMinecraftVersion = {
  id: string;
  folderName: string;
  versionPath: string;
  jsonPath: string;
  mainClass: string;
  minecraftVersion: string;
  type: string;
  inheritsFrom?: string;
  requiredJavaMajor?: number;
  assetIndexId: string;
  clientDownload?: MinecraftDownloadDescriptor;
  /** Absolute client JAR selected from the actual inheritance owner. */
  clientJarPath?: string;
  nativeArchives?: Array<{ path: string; exclude: string[] }>;
  assetIndex?: MinecraftDownloadDescriptor & { id?: string };
  libraries: ParsedMinecraftLibrary[];
  minecraftArguments?: string;
  arguments: {
    game: string[];
    jvm: string[];
  };
  loaderType: MinecraftLoaderType;
};

export type LauncherVersionInfo = {
  versionId: string;
  versionName: string;
  versionPath: string;
  jsonPath: string;
  minecraftVersion: string;
  loaderType: MinecraftLoaderType;
  requiredJavaMajor?: number;
  mainClass: string;
  isModpack: boolean;
  isLaunchable: boolean;
  missing: string[];
  hasMods: boolean;
  hasConfig: boolean;
  hasKubejs: boolean;
  hasResourcepacks: boolean;
  hasSaves: boolean;
  hasLogs: boolean;
  paths: {
    mods: string;
    config: string;
    kubejs: string;
    resourcepacks: string;
    saves: string;
    logs: string;
    latestLog: string;
    crashReports: string;
  };
};

export type LaunchCommand = {
  command: string;
  args: string[];
  cwd: string;
  classpath: string[];
  mainClass: string;
  missing: string[];
};

export type MinecraftLauncherSnapshot = {
  status: 'stopped' | 'running' | 'error';
  pid?: number;
  versionId?: string;
  startedAt?: string;
  exitCode?: number | null;
  lastError?: string;
};
