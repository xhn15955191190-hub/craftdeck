import os from 'node:os';
import { redactSensitiveText } from '../desktop/appConfig.js';
import type { JavaRuntimeInfo, JavaVersionInfo } from './javaRuntimeManager.js';

export type JavaRecommendation = {
  minecraftVersion: string;
  minimumMajor: number;
  recommendedMajor: number;
  maximumMajor?: number;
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
  currentJava?: JavaVersionInfo,
  requiredJavaMajor?: number
): JavaRecommendation {
  const version = parseMinecraftVersion(minecraftVersion);
  let minimumMajor = 8;
  let recommendedMajor = 8;
  let maximumMajor: number | undefined;
  let label = 'Java 8';
  let reason = '旧版 Minecraft 通常建议使用 Java 8。';

  if (typeof requiredJavaMajor === 'number' && Number.isInteger(requiredJavaMajor) && requiredJavaMajor > 0) {
    minimumMajor = requiredJavaMajor;
    recommendedMajor = requiredJavaMajor;
    label = requiredJavaMajor <= 8 ? 'Java 8' : `Java ${requiredJavaMajor} 或更高`;
    if (requiredJavaMajor <= 8) {
      maximumMajor = version.major === 1 && version.minor <= 12 ? 8 : 11;
      reason = `该版本元数据要求 Java ${requiredJavaMajor}；高版本 Java（17/21）可能导致旧版或 Forge 崩溃。`;
    } else {
      reason = `该版本元数据要求 Java ${requiredJavaMajor} 或更高；低于 ${requiredJavaMajor} 将无法启动。`;
    }
  } else if (version.major > 1 || (version.major === 1 && version.minor >= 20 && version.patch >= 5) || (version.major === 1 && version.minor >= 21)) {
    minimumMajor = 21;
    recommendedMajor = 21;
    label = 'Java 21 或更高';
    reason = 'Minecraft 1.20.5+ / 1.21+ 需要 Java 21 或更高；低于 21 将无法启动。';
  } else if (version.major === 1 && version.minor >= 18) {
    minimumMajor = 17;
    recommendedMajor = 17;
    label = 'Java 17';
    reason = 'Minecraft 1.18–1.20.4 通常建议 Java 17。';
  } else if (version.major === 1 && version.minor === 17) {
    minimumMajor = 16;
    recommendedMajor = 16;
    label = 'Java 16';
    reason = 'Minecraft 1.17 通常使用 Java 16。';
  } else if (version.major === 1 && version.minor > 0 && version.minor <= 16) {
    minimumMajor = 8;
    recommendedMajor = 8;
    maximumMajor = version.minor <= 12 ? 8 : 11;
    label = 'Java 8';
    reason = `Minecraft ${minecraftVersion || '1.16 及以下'} 建议使用 Java 8；高版本 Java（17/21）可能导致旧版或 Forge 崩溃。`;
  }

  const compatible = currentJava
    ? currentJava.major >= minimumMajor && (maximumMajor === undefined || currentJava.major <= maximumMajor)
    : false;

  if (currentJava && !compatible) {
    if (currentJava.major < minimumMajor) {
      reason = `需要 ${label}，当前 Java ${currentJava.major} 版本过低，无法启动。`;
    } else if (maximumMajor !== undefined && currentJava.major > maximumMajor) {
      reason = `建议 ${label}，当前 Java ${currentJava.major} 版本过高，可能导致旧版或 Forge 崩溃。`;
    }
  }

  return {
    minecraftVersion,
    minimumMajor,
    recommendedMajor,
    ...(maximumMajor !== undefined ? { maximumMajor } : {}),
    label,
    reason,
    compatible
  };
}

export function pickBestJavaRuntime(
  minecraftVersion: string,
  runtimes: readonly JavaRuntimeInfo[],
  requiredJavaMajor?: number
): JavaRuntimeInfo | undefined {
  const usable = runtimes.filter((runtime) => runtime.exists && runtime.version);
  if (!usable.length) return undefined;
  const recommendation = getJavaRecommendation(minecraftVersion, undefined, requiredJavaMajor);
  const score = (runtime: JavaRuntimeInfo): number => {
    const major = runtime.version!.major;
    const isJavaw = runtime.executable.toLowerCase() === 'javaw.exe' ? 0 : 1;
    const withinMax = recommendation.maximumMajor === undefined || major <= recommendation.maximumMajor;
    if (major === recommendation.recommendedMajor) return isJavaw;
    if (major >= recommendation.minimumMajor && withinMax) {
      return 10 + Math.abs(major - recommendation.recommendedMajor) * 2 + isJavaw;
    }
    if (major >= recommendation.minimumMajor) {
      return 100 + Math.abs(major - recommendation.recommendedMajor) * 2 + isJavaw;
    }
    return 1000 + (recommendation.minimumMajor - major) * 2 + isJavaw;
  };
  return [...usable].sort((a, b) => score(a) - score(b))[0];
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
