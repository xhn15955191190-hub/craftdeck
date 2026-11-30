import { z } from 'zod';

export const launcherAccountIdRequestSchema = z.object({ accountId: z.string().uuid() }).strict();
export const launcherAccountAttemptRequestSchema = z.object({ attemptId: z.string().uuid() }).strict();
export const launcherOfflineAccountRequestSchema = z.object({ name: z.string().regex(/^[A-Za-z0-9_]{1,16}$/) }).strict();
export const launcherYggdrasilLoginRequestSchema = z.object({
  serverUrl: z.string().min(1).max(2048), username: z.string().min(1).max(256), password: z.string().min(1).max(1024),
  attemptId: z.string().uuid().optional()
}).strict();
export const launcherYggdrasilProfileRequestSchema = z.object({
  attemptId: z.string().uuid(), profileId: z.string().min(1).max(36)
}).strict();
export const launcherResolveAccountRequestSchema = z.object({ accountId: z.string().uuid().optional() }).strict();

export type LauncherOfflineAccountRequest = z.infer<typeof launcherOfflineAccountRequestSchema>;
export type LauncherYggdrasilLoginRequest = z.infer<typeof launcherYggdrasilLoginRequestSchema>;
export type LauncherYggdrasilProfileRequest = z.infer<typeof launcherYggdrasilProfileRequestSchema>;
export type LauncherAccountProfile = { id: string; name: string };
export type LauncherAccountSummary = {
  id: string; provider: 'offline' | 'microsoft' | 'authlib'; profile: LauncherAccountProfile;
  status: 'ready' | 'needs_login'; serverUrl?: string; serverName?: string; updatedAt: string;
};
export type LauncherAccountCatalog = {
  accounts: LauncherAccountSummary[]; activeAccountId?: string;
  microsoft: { state: 'configured' | 'needs_configuration' };
};
export type LauncherMicrosoftLoginStart = { state: 'needs_configuration' } | {
  state: 'pending'; attemptId: string; userCode: string; verificationUri: string; expiresAt: string; intervalSeconds: number;
};
export type LauncherYggdrasilLoginResult = { state: 'authenticated'; catalog: LauncherAccountCatalog } | {
  state: 'profile_selection_required'; attemptId: string; profiles: LauncherAccountProfile[]; serverUrl: string;
};

/** Main process only: never expose this type/result via preload, IPC, diagnostics or logging. */
export type LauncherResolvedIdentity = {
  kind: 'offline' | 'microsoft' | 'authlib'; playerName: string; uuid: string; accessToken: string;
  xuid?: string; clientId?: string; authServer?: string; requiresAuthlibInjector?: true;
};

export const launcherAccountErrorCodes = [
  'ACCOUNT_INVALID_REQUEST', 'ACCOUNT_NOT_FOUND', 'ACCOUNT_LIMIT_REACHED', 'ACCOUNT_NETWORK_ERROR',
  'ACCOUNT_INVALID_RESPONSE', 'ACCOUNT_OPERATION_CANCELLED', 'ACCOUNT_LOGIN_EXPIRED', 'ACCOUNT_LOGIN_NOT_FOUND',
  'ACCOUNT_REAUTHENTICATION_REQUIRED', 'ACCOUNT_STORAGE_UNAVAILABLE', 'ACCOUNT_STORAGE_INVALID', 'ACCOUNT_STORAGE_FAILED',
  'MICROSOFT_CLIENT_ID_REQUIRED', 'MICROSOFT_CONFIGURATION_CHANGED', 'MICROSOFT_APP_NOT_APPROVED',
  'MICROSOFT_DEVICE_CODE_FAILED',
  'MICROSOFT_AUTHORIZATION_DECLINED', 'MICROSOFT_XBOX_PROFILE_REQUIRED', 'MICROSOFT_FAMILY_ACTION_REQUIRED',
  'MICROSOFT_XSTS_FAILED', 'MICROSOFT_GAME_NOT_OWNED', 'MICROSOFT_PROFILE_REQUIRED',
  'YGGDRASIL_HTTPS_REQUIRED', 'YGGDRASIL_DISCOVERY_FAILED', 'YGGDRASIL_SERVER_CONFIRMATION_REQUIRED',
  'YGGDRASIL_AUTHENTICATION_FAILED', 'YGGDRASIL_PROFILE_REQUIRED'
] as const;
export type LauncherAccountErrorCode = typeof launcherAccountErrorCodes[number];

/** Errors deliberately contain fixed messages, never upstream bodies or credentials. */
export class LauncherAccountError extends Error {
  readonly name = 'LauncherAccountError';
  constructor(readonly code: LauncherAccountErrorCode, readonly retryable = false) { super(code); }
}
