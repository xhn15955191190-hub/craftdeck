import os from 'node:os';
import { redactSensitiveText } from '../desktop/appConfig.js';
import type { JavaVersionInfo } from './javaRuntimeManager.js';

export type JavaRecommendation = {
  minecraftVersion: string;
  minimumMajor: number;
  recommendedMajor: number;
  label: string;
  reason: string;
  compatible: boolean;
};

export type MemorySuggestion = {
  profile: 'vanilla' | 'small_modpack' | 'large_modpack';
  systemMemoryMb: number;
  maxAllowedMb: number;
  recommendedMinMb: number;
  recommendedMaxMb: number;
  notes: string[];
};

export type JvmArgsAnalysis = {
  redactedArgs: string;
  tokens: string[];
  hasDuplicateXmx: boolean;
  hasDuplicateXms: boolean;
  hasManagedClasspathArgs: boolean;
  hasOversizedMemory: boolean;
  issues: string[];
  warnings: string[];
};

export function getJavaRecommendation(
  minecraftVersion: string,
  currentJava?: JavaVersionInfo
): JavaRecommendation {
  const version = parseMinecraftVersion(minecraftVersion);
  let minimumMajor = 8;
  let recommendedMajor = 8;
  let label = 'Java 8';
  let reason = '旧版 Minecraft 通常建议使用 Java 8。';

  if (version.major > 1 || (version.major === 1 && version.minor >= 20 && version.patch >= 5) || (version.major === 1 && version.minor >= 21)) {
    minimumMajor = 21;
    recommendedMajor = 21;
    label = 'Java 21 或更高';
    reason = 'Minecraft 1.20.5+ / 1.21+ 需要 Java 21 或更高；低于 21 将无法启动。';
  } else if (version.major === 1 && version.minor >= 18) {
    minimumMajor = 17;
    recommendedMajor = 17;
    label = 'Java 17';
    reason = 'Minecraft 1.18+ 通常建议 Java 17。';
  } else if (version.major === 1 && version.minor === 17) {
    minimumMajor = 16;
    recommendedMajor = 16;
    label = 'Java 16';
    reason = 'Minecraft 1.17 通常使用 Java 16。';
  }

  return {
    minecraftVersion,
    minimumMajor,
    recommendedMajor,
    label,
    reason,
    compatible: currentJava ? currentJava.major >= minimumMajor : false
  };
}

export function suggestMemorySettings(options: {
  isModpack: boolean;
  modCount?: number;
  systemMemoryMb?: number;
}): MemorySuggestion {
  const systemMemoryMb = options.systemMemoryMb ?? Math.floor(os.totalmem() / 1024 / 1024);
  const maxAllowedMb = Math.max(2048, roundDownTo512(Math.floor(systemMemoryMb * 0.75)));
  const modCount = options.modCount ?? 0;
  const profile: MemorySuggestion['profile'] = !options.isModpack
    ? 'vanilla'
    : modCount >= 150
      ? 'large_modpack'
      : 'small_modpack';
  const targetMax = profile === 'vanilla' ? 4096 : profile === 'small_modpack' ? 6144 : modCount >= 250 ? 10_240 : 8192;
  const recommendedMaxMb = Math.min(targetMax, maxAllowedMb);
  const recommendedMinMb = Math.min(profile === 'vanilla' ? 512 : 1024, recommendedMaxMb);
  const notes = [
    profile === 'vanilla' ? '原版建议 2G-4G。' : profile === 'small_modpack' ? '小型整合包建议 4G-6G。' : '大型整合包建议 6G-10G。',
    `已按系统内存限制上限约 ${maxAllowedMb} MB 调整。`
  ];
  return {
    profile,
    systemMemoryMb,
    maxAllowedMb,
    recommendedMinMb,
    recommendedMaxMb,
    notes
  };
}

export function analyzeJvmArgs(options: {
  minMemoryMb: number;
  maxMemoryMb: number;
  extraJvmArgs: string;
  systemMemoryMb?: number;
}): JvmArgsAnalysis {
  const { args: tokens, hasUnclosedQuote } = splitCommandLine(options.extraJvmArgs);
  const xmxTokens = tokens.filter((token) => /^-Xmx/i.test(token));
  const xmsTokens = tokens.filter((token) => /^-Xms/i.test(token));
  const managedClasspathArgs = tokens.filter((token) =>
    ['-jar', '-cp', '-classpath', '--class-path'].includes(token)
    || token.startsWith('--class-path=')
    || token.startsWith('-Djava.library.path=')
  );
  const systemMemoryMb = options.systemMemoryMb ?? Math.floor(os.totalmem() / 1024 / 1024);
  const maxAllowedMb = Math.max(2048, roundDownTo512(Math.floor(systemMemoryMb * 0.75)));
  const issues: string[] = [];
  const warnings: string[] = [];

  if (hasUnclosedQuote) {
    issues.push('extraJvmArgs 中存在未闭合的引号（" 或 \'），会导致启动失败。');
  }
  if (xmxTokens.length > 0) {
    issues.push('extraJvmArgs 中包含 -Xmx；启动器已经根据 maxMemoryMb 自动添加 -Xmx，请移除重复项。');
  }
  if (xmsTokens.length > 0) {
    issues.push('extraJvmArgs 中包含 -Xms；启动器已经根据 minMemoryMb 自动添加 -Xms，请移除重复项。');
  }
  if (managedClasspathArgs.length) {
    issues.push(`extraJvmArgs 中包含启动器托管参数：${managedClasspathArgs.join(', ')}。这些参数可能破坏 Minecraft 启动命令。`);
  }
  if (options.maxMemoryMb > maxAllowedMb) {
    warnings.push(`maxMemoryMb=${options.maxMemoryMb} MB 可能过高，建议不超过系统内存约 75%（${maxAllowedMb} MB）。`);
  }
  if (options.minMemoryMb > options.maxMemoryMb) {
    issues.push('minMemoryMb 不能大于 maxMemoryMb。');
  }

  return {
    redactedArgs: redactSensitiveText(options.extraJvmArgs),
    tokens,
    hasDuplicateXmx: xmxTokens.length > 0,
    hasDuplicateXms: xmsTokens.length > 0,
    hasManagedClasspathArgs: managedClasspathArgs.length > 0,
    hasOversizedMemory: options.maxMemoryMb > maxAllowedMb,
    issues,
    warnings
  };
}

function parseMinecraftVersion(version: string): { major: number; minor: number; patch: number } {
  const match = version.match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  return {
    major: match ? Number(match[1]) : 0,
    minor: match?.[2] ? Number(match[2]) : 0,
    patch: match?.[3] ? Number(match[3]) : 0
  };
}

function roundDownTo512(value: number): number {
  return Math.max(0, Math.floor(value / 512) * 512);
}

function splitCommandLine(value: string): { args: string[]; hasUnclosedQuote: boolean } {
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if ((char === '"' || char === "'") && !quote) {
      quote = char;
      continue;
    }
    if (quote === char) {
      quote = undefined;
      continue;
    }
    if (!quote && /\s/.test(char)) {
      if (current) {
        args.push(current);
        current = '';
      }
      continue;
    }
    current += char;
  }
  if (current) args.push(current);
  return { args, hasUnclosedQuote: quote !== undefined };
}
