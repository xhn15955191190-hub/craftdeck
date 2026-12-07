export type DesktopAppConfig = {
  MC_VERSION?: string;
};

const sensitiveValuePattern = /\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|token:[^\s,;:"']+:[0-9a-f-]{16,})\b/gi;
const sensitiveCliFlagPattern = /(--(?:accessToken|clientId|xuid|refreshToken|password)\s+)([^\s"']+|"[^"]*"|'[^']*')/gi;
const sensitiveAssignmentPattern = /(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|bearer|token|secret|password|credential|voiceTurnCredential|cookie)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi;
const urlUserInfoPattern = /([a-z][a-z0-9+.-]*:\/\/)[^\s/@"'<>]+@/gi;

export function redactSensitiveText(text: string): string {
  return text
    .replace(sensitiveValuePattern, '[REDACTED]')
    .replace(sensitiveCliFlagPattern, '$1[REDACTED]')
    .replace(sensitiveAssignmentPattern, '$1[REDACTED]')
    .replace(urlUserInfoPattern, '$1[REDACTED]@');
}
