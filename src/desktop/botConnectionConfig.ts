export function isAbsoluteForgeInstancePath(value: string): boolean {
  return !/[\u0000-\u001f]/.test(value) && (/^[A-Za-z]:[\\/]/.test(value) || /^\/(?!\/)/.test(value));
}
