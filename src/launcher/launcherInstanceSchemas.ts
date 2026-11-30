import { z } from 'zod';

const MAX_LAUNCHER_INSTANCE_ID_CODE_POINTS = 256;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const PATH_SEPARATOR_PATTERN = /[\\/]/u;

declare const launcherInstanceIdBrand: unique symbol;

export type LauncherInstanceId = string & {
  readonly [launcherInstanceIdBrand]: true;
};

export class LauncherInstanceIdValidationError extends Error {
  readonly code = 'invalid_launcher_instance_id';

  constructor() {
    super('Launcher instance ID is invalid.');
    this.name = 'LauncherInstanceIdValidationError';
  }
}

export const launcherInstanceIdSchema = z.string().superRefine((value, context) => {
  const codePointLength = Array.from(value).length;
  if (codePointLength < 1 || codePointLength > MAX_LAUNCHER_INSTANCE_ID_CODE_POINTS) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'Launcher instance ID length is invalid.' });
  }
  if (!value.trim() || value !== value.trim()) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'Launcher instance ID whitespace is invalid.' });
  }
  if (CONTROL_CHARACTER_PATTERN.test(value)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'Launcher instance ID contains control characters.' });
  }
  if (PATH_SEPARATOR_PATTERN.test(value) || value === '.' || value === '..') {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'Launcher instance ID cannot be a path.' });
  }
}).transform((value) => value as LauncherInstanceId);

export function parseLauncherInstanceId(value: unknown): LauncherInstanceId {
  const result = launcherInstanceIdSchema.safeParse(value);
  if (!result.success) throw new LauncherInstanceIdValidationError();
  return result.data;
}
