/**
 * Parse Minecraft "open to LAN" port from launcher log lines.
 * Never treat 25599 as a default probe / test target (reserved elsewhere).
 */

export const FORBIDDEN_LAN_PROBE_PORT = 25599;

const PORT_PATTERNS: RegExp[] = [
  /Local game hosted on port\s+(\d+)/i,
  /本地游戏已在端口\s*(\d+)/,
  /Started serving on\s+(\d+)/i,
  /Hosting on port\s+(\d+)/i
];

export type LanPortDetection = {
  port: number;
  matchedBy: string;
};

export function parseLanPortFromLogLine(line: string): LanPortDetection | null {
  for (const pattern of PORT_PATTERNS) {
    const match = pattern.exec(line);
    if (!match) continue;
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    if (port === FORBIDDEN_LAN_PROBE_PORT) {
      // Detected in log is fine to report; callers must not *probe* this port by default.
      return { port, matchedBy: pattern.source };
    }
    return { port, matchedBy: pattern.source };
  }
  return null;
}

export function assertUsableLanPort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('INVALID_LAN_PORT');
  }
  if (port === FORBIDDEN_LAN_PROBE_PORT) {
    throw new Error('PORT_FORBIDDEN');
  }
}

export function isForbiddenProbePort(port: number): boolean {
  return port === FORBIDDEN_LAN_PROBE_PORT;
}
