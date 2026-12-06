export type JvmPresetId = 'standard-g1gc' | 'generational-zgc' | 'low-memory';

export type JvmOptimizationPreset = {
  id: JvmPresetId;
  label: string;
  summary: string;
  minJavaMajor: number;
  args: string;
};

export const JVM_OPTIMIZATION_PRESETS: readonly JvmOptimizationPreset[] = [
  {
    id: 'standard-g1gc',
    label: '标准 G1GC（推荐）',
    summary: '适配 Java 8–21，平滑垃圾回收停顿，原版与大多数整合包通用',
    minJavaMajor: 8,
    args: '-XX:+UseG1GC -XX:+UnlockExperimentalVMOptions -XX:G1NewSizePercent=20 -XX:G1ReservePercent=20 -XX:MaxGCPauseMillis=50 -XX:G1HeapRegionSize=32M'
  },
  {
    id: 'generational-zgc',
    label: '分代 ZGC（Java 21+）',
    summary: 'Java 21+ 极低卡顿延迟回收器，适合 6G+ 大内存与高帧率体验',
    minJavaMajor: 21,
    args: '-XX:+UseZGC -XX:+ZGenerational'
  },
  {
    id: 'low-memory',
    label: '低内存精简模式',
    summary: '减少闲置堆内存占用，适合 8G 内存轻薄本或小内存实例',
    minJavaMajor: 11,
    args: '-XX:+UseG1GC -XX:MaxGCPauseMillis=30 -XX:G1PeriodicGCInterval=30000'
  }
];

export function checkJvmPresetCompatibility(
  presetId: JvmPresetId,
  javaMajor?: number
): { compatible: boolean; preset: JvmOptimizationPreset; warning?: string } {
  const preset = JVM_OPTIMIZATION_PRESETS.find((p) => p.id === presetId) ?? JVM_OPTIMIZATION_PRESETS[0]!;
  if (typeof javaMajor === 'number' && javaMajor > 0 && javaMajor < preset.minJavaMajor) {
    return {
      compatible: false,
      preset,
      warning: `${preset.label} 需要 Java ${preset.minJavaMajor}+，当前生效的是 Java ${javaMajor}，强行使用可能导致无法启动。`
    };
  }
  return { compatible: true, preset };
}
