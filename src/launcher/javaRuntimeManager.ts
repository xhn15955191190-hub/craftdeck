import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { createGameEnvironment } from './launchIdentity.js';
import {
  javaExecutableNames,
  pathEnvironmentDelimiter
} from './platform.js';

export type JavaRuntimeSource = 'configured' | 'JAVA_HOME' | 'PATH' | 'common';

export type JavaVersionInfo = {
  raw: string;
  major: number;
  version: string;
  checkedPath?: string;
};

export type JavaRuntimeInfo = {
  path: string;
  source: JavaRuntimeSource;
  executable: string;
  exists: boolean;
  version?: JavaVersionInfo;
  error?: string;
};

type SpawnOptions = {
  shell: false;
  windowsHide: boolean;
};

type ChildStream = {
  on(event: 'data', listener: (chunk: Buffer) => void): void;
};

type ChildLike = {
  stdout?: ChildStream | null;
  stderr?: ChildStream | null;
  once(event: 'close', listener: (code: number | null) => void): void;
  once(event: 'error', listener: (error: Error) => void): void;
  kill?: (signal?: string) => boolean;
};

export type JavaSpawn = (command: string, args: string[], options: SpawnOptions) => ChildLike;

export type DiscoverJavaOptions = {
  configuredJavaPath?: string;
  minecraftRoot?: string;
  env?: NodeJS.ProcessEnv;
  commonRoots?: string[];
  readVersion?: (javaPath: string) => Promise<JavaVersionInfo>;
  platform?: NodeJS.Platform;
};

export async function discoverJavaRuntimes(options: DiscoverJavaOptions = {}): Promise<JavaRuntimeInfo[]> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const candidates: Array<{ source: JavaRuntimeSource; javaPath: string }> = [];
  if (options.configuredJavaPath) candidates.push({ source: 'configured', javaPath: options.configuredJavaPath });

  if (options.minecraftRoot?.trim()) {
    candidates.push(...await scanCommonJavaRoot(path.join(options.minecraftRoot, 'runtime'), platform, 4));
  }

  if (env.JAVA_HOME) {
    for (const executable of javaExecutableNames(platform)) {
      candidates.push({ source: 'JAVA_HOME', javaPath: path.join(env.JAVA_HOME, 'bin', executable) });
    }
  }

  for (const entry of splitPathEnv(env.PATH ?? '', platform)) {
    for (const executable of javaExecutableNames(platform)) {
      candidates.push({ source: 'PATH', javaPath: path.join(entry, executable) });
    }
  }

  for (const root of options.commonRoots ?? defaultCommonJavaRoots(env, platform)) {
    candidates.push(...await scanCommonJavaRoot(root, platform));
  }

  const seen = new Set<string>();
  const uniqueCandidates: Array<{ source: JavaRuntimeSource; absolutePath: string; executable: string }> = [];
  for (const candidate of candidates) {
    const absolutePath = path.resolve(candidate.javaPath);
    const key = absolutePath.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const executable = path.basename(absolutePath);
    if (!isJavaExecutableName(executable)) continue;
    if (!isFile(absolutePath)) continue;
    uniqueCandidates.push({ source: candidate.source, absolutePath, executable });
  }

  const versionReader = options.readVersion ?? ((javaPath: string) => readJavaVersion(javaPath));
  const runtimes = await Promise.all(
    uniqueCandidates.map(async ({ source, absolutePath, executable }): Promise<JavaRuntimeInfo> => {
      const runtime: JavaRuntimeInfo = {
        path: absolutePath,
        source,
        executable,
        exists: true
      };
      try {
        runtime.version = await versionReader(absolutePath);
      } catch (error) {
        runtime.error = error instanceof Error ? error.message : String(error);
      }
      return runtime;
    })
  );
  return runtimes.sort((a, b) => sourceRank(a.source) - sourceRank(b.source) || a.path.localeCompare(b.path));
}

export async function readJavaVersion(
  javaPath: string,
  options: { spawn?: JavaSpawn; timeoutMs?: number; platform?: NodeJS.Platform } = {}
): Promise<JavaVersionInfo> {
  const checkedPath = resolveJavaVersionExecutable(javaPath, options.platform);
  const spawn = options.spawn ?? nodeSpawn;
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn(checkedPath, ['-version'], {
      shell: false,
      windowsHide: true,
      env: createGameEnvironment(process.env)
    });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const MAX_PROBE_BYTES = 64 * 1024;
    let settled = false;
    const settle = (action: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      action();
    };
    const onData = (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_PROBE_BYTES) {
        try { child.kill?.(); } catch { /* ignore */ }
        settle(() => reject(new Error('java -version output exceeded safety limit')));
        return;
      }
      chunks.push(Buffer.from(chunk));
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    const timer = setTimeout(() => {
      // A timed-out probe must terminate and reap its child (review
      // round 7, R7-3): the desktop auto-probe fires on every path
      // edit, so a hung `java -version` left running would accumulate
      // orphan processes and their output buffers.
      try { child.kill?.(); } catch { /* child already gone */ }
      settle(() => reject(new Error(`java -version timed out after ${options.timeoutMs ?? 5000}ms`)));
    }, options.timeoutMs ?? 5000);
    child.once('error', (error) => {
      settle(() => reject(error));
    });
    child.once('close', (code) => {
      settle(() => {
        // A failed launch must never be read as a version report: JVM launcher
        // errors print text (e.g. "Failed to load ...jvm.dll") whose embedded
        // paths can contain version-like numbers, which once let a Java that
        // could not start pass verification (acceptance run 7989fb47).
        if (code !== 0) {
          reject(new Error(`java -version failed with exit ${code ?? 'unknown'}`));
          return;
        }
        resolve(Buffer.concat(chunks).toString('utf8'));
      });
    });
  });
  return {
    ...parseJavaVersionOutput(output),
    checkedPath
  };
}

export function parseJavaVersionOutput(output: string): JavaVersionInfo {
  // Scan every line for a strictly shaped version report: JVMs may print
  // notice lines first (e.g. "Picked up JAVA_TOOL_OPTIONS: ..."), and a
  // healthy Java must not be rejected because its version is on line two.
  // Strictness still matters — arbitrary text is never scanned for numbers
  // (see the 7989fb47 false-verification incident).
  for (const rawLine of output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)) {
    const version = extractVersion(rawLine);
    if (version) {
      return {
        raw: rawLine,
        major: parseJavaMajor(version),
        version
      };
    }
  }
  throw new Error('Unable to parse Java version from the provided output');
}

export function resolveJavaVersionExecutable(
  javaPath: string,
  platform: NodeJS.Platform = process.platform
): string {
  const trimmed = javaPath.trim();
  if (!trimmed || trimmed.includes('\0') || /^(\\\\|\/\/)/.test(trimmed)) {
    throw new Error('javaPath must be a local file path');
  }
  const absolutePath = path.resolve(trimmed);
  const executable = path.basename(absolutePath).toLowerCase();
  if (!isJavaExecutableName(executable)) {
    throw new Error('javaPath must point to a java or javaw executable');
  }
  if (!isFile(absolutePath)) {
    throw new Error('javaPath must point to an existing Java executable');
  }
  // Verify canonical realpath target also ends in a java/javaw executable (blocks symlink spoofing)
  const canonical = fs.realpathSync(absolutePath);
  if (!isJavaExecutableName(path.basename(canonical).toLowerCase())) {
    throw new Error('javaPath target must resolve to a java or javaw executable');
  }
  if (executable === 'javaw.exe' || executable === 'javaw') {
    const sibling = path.join(path.dirname(absolutePath), platform === 'win32' ? 'java.exe' : 'java');
    if (isFile(sibling)) {
      const siblingCanon = fs.realpathSync(sibling);
      if (isJavaExecutableName(path.basename(siblingCanon).toLowerCase())) {
        return path.resolve(sibling);
      }
    }
  }
  return absolutePath;
}

function extractVersion(line: string): string | undefined {
  // Only trust text shaped like a Java version report. Scanning arbitrary
  // output for dotted numbers harvests versions out of unrelated text —
  // including the runtime's own path inside a JVM launcher error message.
  const quoted = line.match(/version\s+"([^"]+)"/i);
  if (quoted?.[1]) return quoted[1];
  const prefixed = line.match(/^(?:openjdk|java)\s+(\d+(?:\.\d+)+(?:_[0-9]+)?)\b/i);
  return prefixed?.[1];
}

function parseJavaMajor(version: string): number {
  const parts = version.split(/[._-]/).map((part) => Number(part));
  if (parts[0] === 1 && Number.isFinite(parts[1])) return parts[1];
  return Number.isFinite(parts[0]) ? parts[0] : 0;
}

function splitPathEnv(value: string, platform: NodeJS.Platform): string[] {
  return value
    .split(pathEnvironmentDelimiter(platform))
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1').trim())
    .filter(Boolean);
}

function defaultCommonJavaRoots(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  if (platform === 'win32') {
    return [
      env.ProgramFiles ? path.join(env.ProgramFiles, 'Java') : '',
      env['ProgramFiles(x86)'] ? path.join(env['ProgramFiles(x86)'], 'Java') : '',
      env.ProgramFiles ? path.join(env.ProgramFiles, 'Eclipse Adoptium') : '',
      env.ProgramFiles ? path.join(env.ProgramFiles, 'Microsoft') : '',
      env.ProgramFiles ? path.join(env.ProgramFiles, 'Amazon Corretto') : '',
      env.ProgramFiles ? path.join(env.ProgramFiles, 'Zulu') : '',
      path.join(os.homedir(), 'scoop', 'apps'),
      path.join(os.homedir(), '.jdks')
    ].filter(Boolean);
  }
  if (platform === 'darwin') {
    return [
      '/Library/Java/JavaVirtualMachines',
      path.join(os.homedir(), 'Library', 'Java', 'JavaVirtualMachines'),
      path.join(os.homedir(), '.jdks')
    ];
  }
  return [
    '/usr/lib/jvm',
    '/usr/java',
    path.join(os.homedir(), '.jdks')
  ];
}

async function scanCommonJavaRoot(
  root: string,
  platform: NodeJS.Platform,
  maxDepth = 3
): Promise<Array<{ source: JavaRuntimeSource; javaPath: string }>> {
  const result: Array<{ source: JavaRuntimeSource; javaPath: string }> = [];
  if (!isDirectory(root)) return result;
  await scan(root, 0);
  return result;

  async function scan(currentDir: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    for (const executable of javaExecutableNames(platform)) {
      const candidate = path.join(currentDir, 'bin', executable);
      if (isFile(candidate)) result.push({ source: 'common', javaPath: candidate });
    }
    let entries: Array<import('node:fs').Dirent>;
    try {
      entries = await fsp.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) await scan(path.join(currentDir, entry.name), depth + 1);
    }
  }
}

function isJavaExecutableName(value: string): boolean {
  return ['java.exe', 'javaw.exe', 'java', 'javaw'].includes(value.toLowerCase());
}

function sourceRank(source: JavaRuntimeSource): number {
  return ['configured', 'JAVA_HOME', 'PATH', 'common'].indexOf(source);
}

function isFile(value: string): boolean {
  try {
    return fs.statSync(path.resolve(value)).isFile();
  } catch {
    return false;
  }
}

function isDirectory(value: string): boolean {
  try {
    return fs.statSync(path.resolve(value)).isDirectory();
  } catch {
    return false;
  }
}
