import { redactSensitiveText } from '../desktop/appConfig.js';
import { truncateMiddle } from './logManager.js';

export type DiagnosticKind = 'latest-log' | 'crash-report' | 'launch-failure' | 'mod-conflict';

export type CrashDiagnosticInput = {
  kind: DiagnosticKind;
  evidenceLines: string[];
  truncated: boolean;
  summaryText: string;
};

export type SuspectedCrashMod = {
  fileName: string;
  modHint: string;
  reason: string;
};

export type LocalCrashAnalysis = {
  summary: string;
  possibleCauses: string[];
  suggestions: string[];
  evidenceLines: string[];
  suspectedMods?: SuspectedCrashMod[];
  truncated: boolean;
};

export function buildCrashDiagnosticSummary(options: {
  kind: DiagnosticKind;
  latestLog?: string;
  crashReport?: string;
  launcherError?: string;
  modFiles?: string[];
  maxChars?: number;
}): CrashDiagnosticInput {
  const maxChars = options.maxChars ?? 12_000;
  const combined = redactSensitiveText([
    options.launcherError ? `launcherError:\n${options.launcherError}` : '',
    options.latestLog ? `latest.log:\n${options.latestLog}` : '',
    options.crashReport ? `crash-report:\n${options.crashReport}` : '',
    options.modFiles?.length ? `mods:\n${options.modFiles.join('\n')}` : ''
  ].filter(Boolean).join('\n\n'));
  const evidenceLines = extractEvidenceLines(combined);
  return {
    kind: options.kind,
    evidenceLines,
    truncated: combined.length > maxChars,
    summaryText: truncateMiddle(combined, maxChars)
  };
}

/** Deterministic offline crash analysis without cloud AI calls. */
export function analyzeCrashLocally(options: {
  kind: DiagnosticKind;
  latestLog?: string;
  crashReport?: string;
  launcherError?: string;
  modFiles?: string[];
  maxChars?: number;
}): LocalCrashAnalysis {
  const diagnostic = buildCrashDiagnosticSummary(options);
  const haystack = `${diagnostic.summaryText}\n${diagnostic.evidenceLines.join('\n')}`;
  const possibleCauses: string[] = [];
  const suggestions: string[] = [];

  if (/OutOfMemoryError|Java heap space|GC overhead limit exceeded/i.test(haystack)) {
    possibleCauses.push('游戏分配内存不足（JVM 堆溢出）。');
    suggestions.push('在「实例详情 → 概览与设置」或全局设置中适当调高最大内存（如 4096–6144 MB）。');
  }
  if (/UnsupportedClassVersionError|class file version/i.test(haystack)) {
    possibleCauses.push('当前 Java 主版本与游戏或模组编译版本不匹配。');
    suggestions.push('1.20.5+ 请选择 Java 21，1.18–1.20.4 建议 Java 17，1.16 及更早版本建议 Java 8。');
  }
  if (/Mixin|Mixins|InjectionError|InvalidMixinException/i.test(haystack)) {
    possibleCauses.push('模组 Mixin 注入冲突或版本不兼容。');
    suggestions.push('根据下方异常栈中的 Mod ID，在「内容管理 → 模组」先禁用最近新增或冲突的模组排查。');
  }
  if (/MissingOrUnsupportedMandatoryDependencies|MissingDependency|ModResolutionException/i.test(haystack)) {
    possibleCauses.push('缺少前置依赖模组或加载器版本过低。');
    suggestions.push('核对崩溃行提示的前置 Mod（如 Fabric API、Architectury 等）或更新加载器版本。');
  }
  if (/GLFW|Pixel format not accelerated|OPENGL/i.test(haystack)) {
    possibleCauses.push('显卡驱动或 OpenGL 上下文初始化失败。');
    suggestions.push('请更新显卡驱动，或在笔记本双显卡设置中为 Java 启用独立显卡。');
  }
  if (!possibleCauses.length) {
    possibleCauses.push(
      diagnostic.evidenceLines.length
        ? '日志中出现了异常错误行，请结合下方的关键报错堆栈排查。'
        : '暂未匹配到常见崩溃特征。'
    );
    suggestions.push('建议优先检查证据行里的 Exception / Caused by / FATAL 以及涉及的 Mod 文件名，必要时执行「资源补全与修复」。');
  }

  const suspectedMods = detectSuspectedCrashMods(
    [options.crashReport ?? '', options.latestLog ?? '', options.launcherError ?? ''].join('\n'),
    options.modFiles ?? []
  );
  if (suspectedMods.length > 0) {
    const names = suspectedMods.map((m) => m.fileName).join('、');
    suggestions.unshift(`疑似引发崩溃的模组：${names}。可先一键停用后重新启动验证。`);
  }

  return {
    summary: possibleCauses[0]!,
    possibleCauses,
    suggestions,
    evidenceLines: diagnostic.evidenceLines,
    ...(suspectedMods.length > 0 ? { suspectedMods } : {}),
    truncated: diagnostic.truncated
  };
}

const IGNORED_MOD_TOKENS = new Set([
  'minecraft', 'java', 'forge', 'neoforge', 'fabric', 'fabricloader', 'fabric-loader',
  'quilt', 'quilt_loader', 'fml', 'mixin', 'spongepowered', 'mojang', 'lwjgl', 'netty'
]);

function normalizeModToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

export function detectSuspectedCrashMods(
  rawLogText: string,
  modFiles: readonly string[]
): SuspectedCrashMod[] {
  if (!rawLogText.trim() || !modFiles.length) return [];

  const enabledModFiles = modFiles.filter((f) => !f.toLowerCase().endsWith('.disabled'));
  const activeFiles = enabledModFiles.length > 0 ? enabledModFiles : [...modFiles];
  const fileEntries = activeFiles.map((fileName) => {
    const stem = fileName.replace(/\.jar(\.disabled)?$/i, '');
    const baseToken = stem.split(/[-_+]/)[0] || stem;
    return {
      fileName,
      lower: fileName.toLowerCase(),
      normStem: normalizeModToken(stem),
      normBase: normalizeModToken(baseToken)
    };
  });

  const found = new Map<string, SuspectedCrashMod>();
  const record = (fileName: string, modHint: string, reason: string) => {
    if (!found.has(fileName)) {
      found.set(fileName, { fileName, modHint, reason });
    }
  };

  // 1. Direct .jar filename mentions in crash stack / Mod File lines
  const jarMentions = rawLogText.matchAll(/([A-Za-z0-9._+-]+\.jar)\b/gi);
  for (const match of jarMentions) {
    const jarLower = match[1]!.toLowerCase();
    const hit = fileEntries.find((f) => f.lower === jarLower);
    if (hit) {
      record(hit.fileName, hit.fileName, '崩溃报告或堆栈中直接引用了该模组文件');
    }
  }

  // 2. Explicit suspected / mixin / mod failure markers
  const hintPatterns: Array<{ re: RegExp; reason: string }> = [
    { re: /Mixin\s+apply\s+for\s+mod\s+([a-z0-9_-]{3,40})\s+failed/gi, reason: 'Mixin 注入失败' },
    { re: /from\s+mod\s+([a-z0-9_-]{3,40})\b/gi, reason: '堆栈指向该模组' },
    { re: /Suspected\s+Mods?:\s*([^\r\n]+)/gi, reason: '崩溃报告直接标记为嫌疑模组' },
    { re: /Mod\s+File:\s*\/?([A-Za-z0-9._+-]+\.jar)/gi, reason: 'Forge/NeoForge 指向该模组文件' },
    { re: /Mod\s+ID:\s*'?([a-z0-9_-]{3,40})'?/gi, reason: '崩溃报告指向该 Mod ID' }
  ];

  for (const { re, reason } of hintPatterns) {
    for (const match of rawLogText.matchAll(re)) {
      const captured = (match[1] ?? '').trim();
      if (!captured) continue;
      const tokens = captured.split(/[,()\s/\\]+/).filter((t) => t.length >= 3);
      for (const token of tokens) {
        const norm = normalizeModToken(token);
        if (norm.length < 3 || IGNORED_MOD_TOKENS.has(token.toLowerCase()) || IGNORED_MOD_TOKENS.has(norm)) {
          continue;
        }
        const hit = fileEntries.find(
          (f) => f.lower === token.toLowerCase() || f.normBase === norm || (norm.length >= 5 && f.normStem.includes(norm))
        );
        if (hit) {
          record(hit.fileName, token, reason);
        }
      }
    }
  }

  return Array.from(found.values()).slice(0, 5);
}

function extractEvidenceLines(text: string): string[] {
  const highPriorityPatterns = [
    /exception/i,
    /caused by/i,
    /fatal/i,
    /crash/i,
    /error/i,
    /outofmemoryerror/i,
    /\bat\s+[\w.$]+\(/
  ];
  const contextPatterns = [
    /\bmod\b/i,
    /mixin/i,
    /forge/i,
    /fabric/i,
    /neoforge/i
  ];
  const lines = text.split(/\r?\n/);
  const highMatches: Array<{ index: number; formatted: string }> = [];
  const contextMatches: Array<{ index: number; formatted: string }> = [];
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    const formatted = `${index + 1}: ${line.slice(0, 500)}`;
    if (highPriorityPatterns.some((pattern) => pattern.test(line))) {
      highMatches.push({ index, formatted });
    } else if (contextPatterns.some((pattern) => pattern.test(line))) {
      contextMatches.push({ index, formatted });
    }
  }
  const selected = new Map<number, string>();
  for (const match of highMatches.slice(-30)) {
    selected.set(match.index, match.formatted);
  }
  for (let i = contextMatches.length - 1; i >= 0 && selected.size < 40; i -= 1) {
    const match = contextMatches[i]!;
    if (!selected.has(match.index)) {
      selected.set(match.index, match.formatted);
    }
  }
  return [...selected.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, formatted]) => formatted);
}
