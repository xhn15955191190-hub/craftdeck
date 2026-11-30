export type DesktopAppConfig = {
  MC_VERSION?: string;
};

const sensitiveValuePattern = /\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,})\b/g;
const sensitiveAssignmentPattern = /(api[_-]?key|authorization|bearer|token|secret|password|cookie)(\s*[:=]\s*)[^\s,;]+/gi;
const urlUserInfoPattern = /([a-z][a-z0-9+.-]*:\/\/)[^\s/@"'<>]+@/gi;

export function redactSensitiveText(text: string): string {
  return text
    .replace(sensitiveValuePattern, '[REDACTED]')
    .replace(sensitiveAssignmentPattern, '$1$2[REDACTED]')
    .replace(urlUserInfoPattern, '$1[REDACTED]@');
}
