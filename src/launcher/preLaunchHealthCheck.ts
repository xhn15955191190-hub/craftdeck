import fs from 'node:fs/promises';
import path from 'node:path';
import { redactSensitiveText, type DesktopAppConfig } from '../desktop/appConfig.js';
import type { JavaVersionInfo } from './javaRuntimeManager.js';
import type { LauncherSettings, LauncherVersionInfo } from './launcherSchemas.js';
import { analyzeJvmArgs, getJavaRecommendation } from './runtimeAdvisor.js';

export type PreLaunchHealthCheckId =
  | 'java_exists'
  | 'java_version'
  | 'version_jar'
  | 'libraries'
  | 'assets'
  | 'data_writable'
  | 'logs_writable'
  | 'jvm_args';

export type PreLaunchHealthCheckItem = {
  id: PreLaunchHealthCheckId;
  label: string;
  ok: boolean;
  severity: 'ok' | 'warning' | 'error';
  detail: string;
};

export type PreLaunchHealthCheckResult = {
  ok: boolean;
  checkedAt: string;
  items: PreLaunchHealthCheckItem[];
};

export async function runPreLaunchHealthCheck(options: {
  settings: LauncherSettings;
  config?: DesktopAppConfig;
  dataDir: string;
  logsDir: string;
  selectedVersion?: LauncherVersionInfo;
  javaVersion?: JavaVersionInfo;
  systemMemoryMb?: number;
  now?: () => string;
}): Promise<PreLaunchHealthCheckResult> {
  const items: PreLaunchHealthCheckItem[] = [];
  const selectedVersion = options.selectedVersion;

  const javaExists = await isExistingJavaExecutable(options.settings.javaPath);
  items.push(item({
    id: 'java_exists',
    label: 'Java 可执行文件',
    ok: javaExists,
    severity: javaExists ? 'ok' : 'error',
    detail: javaExists ? options.settings.javaPath : 'Java 路径不存在，或不是 java.exe/javaw.exe。'
  }));

  const recommendation = getJavaRecommendation(
    selectedVersion?.minecraftVersion || options.config?.MC_VERSION || '',
    options.javaVersion,
    selectedVersion?.requiredJavaMajor
  );
  const javaVersionTooOld = Boolean(options.javaVersion && options.javaVersion.major < recommendation.minimumMajor);
  items.push(item({
    id: 'java_version',
    label: 'Java 版本建议',
    ok: !javaVersionTooOld,
    severity: !options.javaVersion
      ? 'warning'
      : javaVersionTooOld
        ? 'error'
        : recommendation.compatible
          ? 'ok'
          : 'warning',
    detail: options.javaVersion
      ? `当前 Java ${options.javaVersion.version}，${recommendation.reason}`
      : `未读取到 Java 版本，建议 ${recommendation.label}。`
  }));

  const missing = selectedVersion?.missing ?? [];
  const jarMissing = missing.filter((entry) => entry.startsWith('versions/'));
  const libraryMissing = missing.filter((entry) => entry.startsWith('libraries/'));
  const assetMissing = missing.filter((entry) => entry.startsWith('assets/'));
  items.push(item({
    id: 'version_jar',
    label: '版本 JAR',
    ok: Boolean(selectedVersion) && jarMissing.length === 0 && Boolean(selectedVersion?.mainClass),
    severity: Boolean(selectedVersion) && jarMissing.length === 0 && Boolean(selectedVersion?.mainClass) ? 'ok' : 'error',
    detail: !selectedVersion ? '未选择 Minecraft 版本。' : jarMissing.length ? jarMissing.join(', ') : selectedVersion.mainClass ? '版本 JAR 正常' : 'mainClass 缺失。'
  }));
  items.push(item({
    id: 'libraries',
    label: '依赖库',
    ok: Boolean(selectedVersion) && libraryMissing.length === 0,
    severity: Boolean(selectedVersion) && libraryMissing.length === 0 ? 'ok' : 'error',
    detail: !selectedVersion ? '未选择 Minecraft 版本。' : libraryMissing.length ? libraryMissing.slice(0, 20).join(', ') : '依赖库完整'
  }));
  items.push(item({
    id: 'assets',
    label: '资源文件',
    ok: Boolean(selectedVersion) && assetMissing.length === 0,
    severity: Boolean(selectedVersion) && assetMissing.length === 0 ? 'ok' : 'error',
    detail: !selectedVersion ? '未选择 Minecraft 版本。' : assetMissing.length ? assetMissing.join(', ') : '资源文件完整'
  }));

  items.push(await writableItem('data_writable', '数据目录可写', options.dataDir));
  items.push(await writableItem('logs_writable', '日志目录可写', options.logsDir));

  const jvm = analyzeJvmArgs({
    minMemoryMb: options.settings.minMemoryMb,
    maxMemoryMb: options.settings.maxMemoryMb,
    extraJvmArgs: options.settings.extraJvmArgs,
    systemMemoryMb: options.systemMemoryMb
  });
  const jvmHasError = jvm.hasManagedClasspathArgs || jvm.issues.length > 0 || options.settings.minMemoryMb > options.settings.maxMemoryMb;
  items.push(item({
    id: 'jvm_args',
    label: 'JVM 参数',
    ok: !jvmHasError,
    severity: jvmHasError ? 'error' : jvm.issues.length || jvm.warnings.length ? 'warning' : 'ok',
    detail: [...jvm.issues, ...jvm.warnings].join('；') || 'JVM 参数未发现明显问题。'
  }));

  return {
    ok: items.every((entry) => entry.severity !== 'error' && entry.ok),
    checkedAt: options.now?.() ?? new Date().toISOString(),
    items
  };
}

function item(input: PreLaunchHealthCheckItem): PreLaunchHealthCheckItem {
  return {
    ...input,
    detail: redactSensitiveText(input.detail)
  };
}

async function writableItem(id: 'data_writable' | 'logs_writable', label: string, dirPath: string): Promise<PreLaunchHealthCheckItem> {
  try {
    await fs.mkdir(dirPath, { recursive: true });
    const filePath = path.join(dirPath, `.runtime-check-${Date.now()}.tmp`);
    await fs.writeFile(filePath, 'ok', 'utf8');
    await fs.rm(filePath, { force: true });
    return item({ id, label, ok: true, severity: 'ok', detail: dirPath });
  } catch (error) {
    return item({
      id,
      label,
      ok: false,
      severity: 'error',
      detail: error instanceof Error ? error.message : String(error)
    });
  }
}

async function isExistingJavaExecutable(javaPath: string): Promise<boolean> {
  try {
    const fileName = path.basename(javaPath).toLowerCase();
    if (!['java.exe', 'javaw.exe', 'java', 'javaw'].includes(fileName)) return false;
    const stat = await fs.stat(javaPath);
    return stat.isFile();
  } catch {
    return false;
  }
}
