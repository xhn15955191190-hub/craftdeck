import { z } from 'zod';

export const MULTIPLAYER_IPC = {
  getStatus: 'multiplayer:getStatus',
  hostStart: 'multiplayer:host.start',
  hostContinue: 'multiplayer:host.continue',
  hostStop: 'multiplayer:host.stop',
  joinStart: 'multiplayer:join.start',
  joinStop: 'multiplayer:join.stop',
  inviteCopy: 'multiplayer:invite.copy',
  feedLogLine: 'multiplayer:feedLogLine',
  event: 'multiplayer:event'
} as const;

const optionalHostPlayerName = z
  .string()
  .trim()
  .max(64)
  .optional()
  .transform((value) => (value ? value : undefined));

export const multiplayerHostStartSchema = z
  .object({
    lanPort: z.number().int().min(1).max(65535).optional(),
    hostPlayerName: optionalHostPlayerName
  })
  .strict();

export const multiplayerHostContinueSchema = z
  .object({
    lanPort: z.number().int().min(1).max(65535),
    hostPlayerName: optionalHostPlayerName
  })
  .strict();

export const multiplayerJoinStartSchema = z
  .object({
    inviteCode: z.string().max(512)
  })
  .strict();

export const multiplayerFeedLogLineSchema = z
  .object({
    line: z.string().min(1).max(4000),
    hostPlayerName: optionalHostPlayerName
  })
  .strict();

export type MultiplayerHostStartRequest = z.infer<typeof multiplayerHostStartSchema>;
export type MultiplayerHostContinueRequest = z.infer<typeof multiplayerHostContinueSchema>;
export type MultiplayerJoinStartRequest = z.infer<typeof multiplayerJoinStartSchema>;
export type MultiplayerFeedLogLineRequest = z.infer<typeof multiplayerFeedLogLineSchema>;

/** Serializable IPC failure — do not rely on Error custom props across Electron IPC. */
export type MultiplayerIpcFailure = {
  ok: false;
  code: string;
  message: string;
};

export type MultiplayerIpcSuccess<T> = { ok: true } & T;

export type MultiplayerIpcResult<T> = MultiplayerIpcSuccess<T> | MultiplayerIpcFailure;
