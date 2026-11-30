/**
 * Adapter for optional auto-join address passed into launcher:start.
 *
 * Compatible with launcher/home-p0-20261031 @711aa2f (not cherry-picked here):
 *   serverAddress?: { host: string; port: number }
 *
 * After home-p0 merges to main, rebase and wire this into invokeLaunchHomeMinecraft /
 * desktopApi.startMinecraft 4th argument. Until then we only produce the payload shape.
 */

/** Mirrors home-p0 LaunchServerAddress / desktopApi.startMinecraft serverAddress. */
export type ServerAddress = {
  host: string;
  port: number;
};

export type LaunchServerAddressPayload = {
  serverAddress: ServerAddress;
};

export type BuildServerAddressInput = {
  host: string;
  port: number;
};

/**
 * Normalize host for Minecraft quick-play / --server.
 * IPv6 literals get brackets (same policy as home-p0); hostnames and IPv4 unchanged.
 */
export function formatMinecraftServerHost(host: string): string {
  const trimmed = host.trim();
  if (!trimmed) throw new Error('SERVER_HOST_EMPTY');
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) return trimmed;
  // Naive IPv6 detection: contains ':' and is not host:port (we only accept bare host).
  if (trimmed.includes(':') && !/^\d+\.\d+\.\d+\.\d+$/.test(trimmed)) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

export function buildServerAddress(input: BuildServerAddressInput): ServerAddress {
  const port = Number(input.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('SERVER_PORT_INVALID');
  }
  return {
    host: formatMinecraftServerHost(input.host),
    port
  };
}

/** Optional 4th argument object for startMinecraft once home-p0 lands. */
export function toStartMinecraftServerAddressArg(
  input: BuildServerAddressInput | null | undefined
): ServerAddress | undefined {
  if (!input) return undefined;
  return buildServerAddress(input);
}

export function toLaunchServerAddressPayload(
  input: BuildServerAddressInput
): LaunchServerAddressPayload {
  return { serverAddress: buildServerAddress(input) };
}
