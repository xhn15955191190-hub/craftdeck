import os from 'node:os';

export type LauncherPlatformContext = {
  platform: NodeJS.Platform;
  arch: NodeJS.Architecture;
  osRelease: string;
};

export function resolveLauncherPlatformContext(
  overrides: Partial<LauncherPlatformContext> = {}
): LauncherPlatformContext {
  return {
    platform: overrides.platform ?? process.platform,
    arch: overrides.arch ?? process.arch,
    osRelease: overrides.osRelease ?? os.release()
  };
}

export function minecraftOsName(platform: NodeJS.Platform): 'windows' | 'osx' | 'linux' {
  if (platform === 'win32') return 'windows';
  if (platform === 'darwin') return 'osx';
  return 'linux';
}

export function minecraftArchAliases(arch: NodeJS.Architecture): string[] {
  if (arch === 'x64') return ['x64', 'x86_64', 'amd64'];
  if (arch === 'ia32') return ['x86', 'i386', 'ia32'];
  if (arch === 'arm64') return ['arm64', 'aarch64'];
  return [arch];
}

export function minecraftNativeArch(arch: NodeJS.Architecture): string {
  if (arch === 'x64') return '64';
  if (arch === 'ia32') return '32';
  return arch;
}

export function javaExecutableNames(platform: NodeJS.Platform): string[] {
  return platform === 'win32'
    ? ['java.exe', 'javaw.exe']
    : ['java', 'javaw'];
}

export function pathEnvironmentDelimiter(platform: NodeJS.Platform): string {
  return platform === 'win32' ? ';' : ':';
}
