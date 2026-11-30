import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Main-process only. Never persist this object in a renderer report or launcher settings. */
export type LaunchIdentity = {
  kind: 'offline' | 'microsoft' | 'authlib';
  playerName: string;
  uuid: string;
  accessToken: string;
  xuid?: string;
  clientId?: string;
  authServer?: string;
  authlibInjectorPath?: string;
};

export function generateOfflineUuid(playerName: string): string {
  const hash = crypto.createHash('md5').update(`OfflinePlayer:${playerName}`).digest();
  hash[6] = (hash[6]! & 0x0f) | 0x30;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

export function offlineLaunchIdentity(playerName: string): LaunchIdentity {
  return { kind: 'offline', playerName, uuid: generateOfflineUuid(playerName), accessToken: 'offline' };
}

function validLaunchPlayerName(kind: LaunchIdentity['kind'], playerName: string): boolean {
  if (kind === 'authlib') {
    const codePoints = Array.from(playerName).length;
    return codePoints >= 1 && codePoints <= 64 && playerName.trim() === playerName && !/[\u0000-\u001f\u007f]/.test(playerName);
  }
  return /^[A-Za-z0-9_]{1,16}$/.test(playerName);
}

export function validateLaunchIdentity(identity: LaunchIdentity): LaunchIdentity {
  if (!['offline', 'microsoft', 'authlib'].includes(identity.kind)
    || !validLaunchPlayerName(identity.kind, identity.playerName)
    || !/^(?:[a-f\d]{32}|[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12})$/i.test(identity.uuid)
    || !identity.accessToken || /[\u0000-\u001f\u007f]/.test(identity.accessToken)) throw new Error('LAUNCH_IDENTITY_INVALID');
  if (identity.kind !== 'offline' && identity.accessToken === 'offline') throw new Error('LAUNCH_IDENTITY_TOKEN_REQUIRED');
  if (identity.kind === 'authlib') {
    let server: URL;
    try { server = new URL(identity.authServer ?? ''); } catch { throw new Error('AUTHLIB_SERVER_INVALID'); }
    if (server.protocol !== 'https:' || server.username || server.password || server.hash || server.search) throw new Error('AUTHLIB_SERVER_INVALID');
    if (!identity.authlibInjectorPath || !path.isAbsolute(identity.authlibInjectorPath)) throw new Error('AUTHLIB_INJECTOR_REQUIRED');
    const stat = fs.lstatSync(identity.authlibInjectorPath);
    if (!stat.isFile() || stat.isSymbolicLink() || !identity.authlibInjectorPath.toLowerCase().endsWith('.jar')) throw new Error('AUTHLIB_INJECTOR_INVALID');
  }
  return { ...identity };
}

export function redactLaunchText(text: string, identity?: LaunchIdentity): string {
  let result = text;
  for (const secret of [identity?.accessToken, identity?.xuid, identity?.clientId].filter((value): value is string => Boolean(value && value !== 'offline' && value !== '0'))) {
    result = result.split(secret).join('[REDACTED]');
  }
  return result.replace(/((?:--accessToken|--clientId|--xuid|access[_-]?token|authorization)\s*[=:]?\s*)[^\s,;]+/gi, '$1[REDACTED]');
}

export function redactLaunchArguments(args: string[], identity?: LaunchIdentity): string[] {
  return args.map((value, index) => ['--accessToken', '--clientId', '--xuid'].includes(args[index - 1] ?? '')
    ? '[REDACTED]' : redactLaunchText(value, identity));
}

/** Preserve OS/JRE variables while excluding unrelated application credentials and JVM injection. */
export function createGameEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(source).filter(([key]) =>
    !/(?:OPENAI|ANTHROPIC|GEMINI|GROK|DEEPSEEK|OLLAMA|CODEX|COMPANION|TOKEN|SECRET|PASSWORD|API_KEY|APIKEY|CREDENTIAL)/i.test(key)
    && !/^(?:JAVA_TOOL_OPTIONS|JDK_JAVA_OPTIONS|_JAVA_OPTIONS|NODE_OPTIONS|ELECTRON_RUN_AS_NODE)$/i.test(key)));
}
