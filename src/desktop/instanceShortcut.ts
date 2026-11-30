import path from 'node:path';
import { z } from 'zod';
import { launcherInstanceIdSchema } from '../launcher/launcherInstanceSchemas.js';
import { resolveStableLauncherPath } from './launcherShortcutMigration.js';

/**
 * Instance desktop shortcuts (Windows only).
 *
 * A shortcut starts the launcher with `--instance=<id>`. At startup the id is
 * only used to PRESELECT the instance in the renderer; it never launches the
 * game. Everything here is pure so the argv parsing, request validation and
 * shortcut planning can be tested without Electron.
 */
export const INSTANCE_LAUNCH_ARG_PREFIX = '--instance=';
/** Main -> renderer push when a second-instance shortcut carries --instance=<id>. */
export const INSTANCE_SHORTCUT_SELECTION_CHANNEL = 'launcher:instances:shortcutSelection';
const MAX_SHORTCUT_BASE_NAME_CODE_POINTS = 80;
const MAX_SHORTCUT_COLLISION_SUFFIX = 99;
const UNSAFE_FILE_NAME_CHARACTERS = /[\u0000-\u001f\u007f<>:"/\\|?*]/g;
const WINDOWS_RESERVED_FILE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export class InstanceShortcutError extends Error {
  constructor(readonly code: 'instance_shortcut_unsupported' | 'instance_shortcut_name_conflict' | 'instance_shortcut_write_failed' | 'instance_shortcut_launcher_missing', message: string) {
    super(message);
    this.name = 'InstanceShortcutError';
  }
}

/** Instance ids become a command-line argument, so quotes are rejected on top of the folder-name rules. */
export const shortcutInstanceIdSchema = launcherInstanceIdSchema.refine(
  (value) => !value.includes('"'),
  { message: 'Launcher instance ID cannot contain quotes.' }
);

const instanceShortcutRequestSchema = z.object({
  instanceId: shortcutInstanceIdSchema,
  displayName: z.string().max(200).optional()
}).strict();

export type InstanceShortcutRequest = z.infer<typeof instanceShortcutRequestSchema>;

export function validateInstanceShortcutRequest(payload: unknown): InstanceShortcutRequest {
  return instanceShortcutRequestSchema.parse(payload);
}

/** Returns the last valid `--instance=<id>` value, or undefined. Invalid values are ignored, never guessed. */
export function parseInstanceLaunchArg(argv: readonly unknown[]): string | undefined {
  let candidate: string | undefined;
  for (const arg of argv) {
    if (typeof arg !== 'string') continue;
    if (arg === '--') break;
    if (arg.startsWith(INSTANCE_LAUNCH_ARG_PREFIX)) candidate = arg.slice(INSTANCE_LAUNCH_ARG_PREFIX.length);
  }
  if (candidate === undefined) return undefined;
  const parsed = shortcutInstanceIdSchema.safeParse(candidate);
  return parsed.success ? parsed.data : undefined;
}

/** The startup preselection is handed out once, so a recreated window does not override a later manual choice. */
/** Parse second-instance argv; returns a payload to push, or undefined if no valid id. */
export function secondInstanceShortcutPayload(argv: readonly unknown[]): { instanceId: string } | undefined {
  const instanceId = parseInstanceLaunchArg(argv);
  return instanceId ? { instanceId } : undefined;
}

export function createStartupInstanceSelection(argv: readonly unknown[]) {
  let pending = parseInstanceLaunchArg(argv);
  return {
    take(): string | undefined {
      const value = pending;
      pending = undefined;
      return value;
    }
  };
}

function cleanFileNamePart(value: string): string {
  return value.replace(UNSAFE_FILE_NAME_CHARACTERS, '').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '');
}

export function toShortcutFileBaseName(displayName: string | undefined, instanceId: string): string {
  let name = cleanFileNamePart(displayName ?? '') || cleanFileNamePart(instanceId);
  name = cleanFileNamePart(Array.from(name).slice(0, MAX_SHORTCUT_BASE_NAME_CODE_POINTS).join(''));
  if (!name) name = 'Minecraft';
  if (WINDOWS_RESERVED_FILE_NAME.test(name)) name = `${name}_`;
  return name;
}

function quoteWindowsArgument(value: string): string {
  const trimmed = value.replace(/[\\/]+$/, '');
  return /[\s"]/.test(trimmed) ? `"${trimmed.replace(/"/g, '')}"` : trimmed;
}

export type InstanceShortcutPlanInput = {
  platform: NodeJS.Platform;
  desktopDir: string;
  execPath: string;
  isPackaged: boolean;
  appPath: string;
  instanceId: string;
  displayName?: string;
  exists: (candidatePath: string) => boolean;
};

export type InstanceShortcutOptions = {
  target: string;
  args: string;
  cwd: string;
  description: string;
  icon: string;
  iconIndex: number;
};

export type InstanceShortcutPlan = { shortcutPath: string; options: InstanceShortcutOptions };

export function planInstanceShortcut(input: InstanceShortcutPlanInput): InstanceShortcutPlan {
  if (input.platform !== 'win32') {
    throw new InstanceShortcutError('instance_shortcut_unsupported', 'Instance desktop shortcuts are only supported on Windows.');
  }
  const instanceId = shortcutInstanceIdSchema.parse(input.instanceId);
  const baseName = toShortcutFileBaseName(input.displayName, instanceId);
  // Never overwrite an existing file: pick "<name> (2).lnk", "<name> (3).lnk", ...
  let shortcutPath = path.win32.join(input.desktopDir, `${baseName}.lnk`);
  for (let suffix = 2; input.exists(shortcutPath); suffix += 1) {
    if (suffix > MAX_SHORTCUT_COLLISION_SUFFIX) {
      throw new InstanceShortcutError('instance_shortcut_name_conflict', 'Too many shortcuts with the same name on the desktop.');
    }
    shortcutPath = path.win32.join(input.desktopDir, `${baseName} (${suffix}).lnk`);
  }
  const instanceArg = quoteWindowsArgument(`${INSTANCE_LAUNCH_ARG_PREFIX}${instanceId}`);
  // Unpackaged (dev) Electron needs the app path before the switch.
  const args = input.isPackaged ? instanceArg : `${quoteWindowsArgument(input.appPath)} ${instanceArg}`;
  const target = input.isPackaged ? resolveStableLauncherPath(input) : input.execPath;
  if (!target) {
    throw new InstanceShortcutError('instance_shortcut_launcher_missing', 'The stable launcher is unavailable. Reinstall the complete launcher package; direct EXE shortcuts cannot guarantee rollback.');
  }
  return {
    shortcutPath,
    options: {
      target,
      args,
      cwd: path.win32.dirname(target),
      description: `Open the launcher with instance ${instanceId} preselected`,
      icon: input.execPath,
      iconIndex: 0
    }
  };
}

/** Main-process queue for second-instance shortcut selection until the renderer can receive it. */
export type ShortcutDeliveryState = {
  pendingInstanceId?: string;
  subscriberReady: boolean;
};

export function createShortcutDeliveryState(): ShortcutDeliveryState {
  return { subscriberReady: false };
}

/** Always keep the latest id; deliver only when the renderer subscriber is ready. */
export function queueShortcutInstanceSelection(
  state: ShortcutDeliveryState,
  instanceId: string
): { state: ShortcutDeliveryState; deliverNow?: string } {
  if (!instanceId) return { state };
  if (state.subscriberReady) {
    return { state: { ...state, pendingInstanceId: undefined }, deliverNow: instanceId };
  }
  return { state: { ...state, pendingInstanceId: instanceId } };
}

/** Flush the latest pending id when the renderer subscription becomes ready. */
export function markShortcutSubscriberReady(
  state: ShortcutDeliveryState
): { state: ShortcutDeliveryState; deliverNow?: string } {
  const next: ShortcutDeliveryState = { ...state, subscriberReady: true };
  if (state.pendingInstanceId) {
    return { state: { ...next, pendingInstanceId: undefined }, deliverNow: state.pendingInstanceId };
  }
  return { state: next };
}

/** Window destroyed/reloaded: keep pending, require a fresh ready signal before send. */
export function markShortcutSubscriberNotReady(
  state: ShortcutDeliveryState
): ShortcutDeliveryState {
  return { ...state, subscriberReady: false };
}
