import path from 'node:path';
import type { RepairItem, RepairPlan } from './downloadSchemas.js';

export function createDownloadQueueItems(plan: RepairPlan): RepairItem[] {
  const seen = new Set<string>();
  return allRepairItems(plan).filter((item) => {
    if (!item.canAutoRepair) return false;
    const key = path.resolve(item.targetPath).toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function allRepairItems(plan: RepairPlan): RepairItem[] {
  return [
    ...plan.missingVersionJar,
    ...plan.missingLibraries,
    ...plan.missingAssetsIndex,
    ...plan.missingAssetsObjects,
    ...plan.missingNatives
  ];
}
