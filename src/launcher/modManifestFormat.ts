export function formatModManifestText(options: {
  instanceTitle: string;
  minecraftVersion: string;
  loaderLabel: string;
  mods: ReadonlyArray<{
    name: string;
    version?: string;
    fileName: string;
    enabled: boolean;
  }>;
}): string {
  const enabled = options.mods.filter((m) => m.enabled);
  const disabled = options.mods.filter((m) => !m.enabled);
  const lines: string[] = [
    `# ${options.instanceTitle} 模组清单`,
    `Minecraft ${options.minecraftVersion} · ${options.loaderLabel} · 已启用 ${enabled.length} / 共 ${options.mods.length}`,
    ''
  ];
  for (const m of enabled) {
    lines.push(`- ${m.name}${m.version ? ` (${m.version})` : ''} — ${m.fileName}`);
  }
  if (disabled.length > 0) {
    lines.push('', `## 已停用 (${disabled.length})`);
    for (const m of disabled) {
      lines.push(`- [停用] ${m.name}${m.version ? ` (${m.version})` : ''} — ${m.fileName}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
