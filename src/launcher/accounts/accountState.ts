import { z } from 'zod';

const profileSchema = z.object({ id: z.string().uuid(), name: z.string().min(1).max(64) }).strict();
const credentialsSchema = z.object({
  accessToken: z.string().min(1).max(65536), clientToken: z.string().min(1).max(256).optional(),
  refreshToken: z.string().min(1).max(65536).optional(), expiresAt: z.number().finite().optional(),
  microsoftClientId: z.string().uuid().optional(), xuid: z.string().max(64).optional()
}).strict();
export const storedLauncherAccountSchema = z.object({
  id: z.string().uuid(), provider: z.enum(['offline', 'microsoft', 'authlib']), profile: profileSchema,
  status: z.enum(['ready', 'needs_login']), updatedAt: z.string().datetime(), revision: z.number().int().nonnegative(),
  serverUrl: z.string().max(2048).optional(), serverName: z.string().max(128).optional(),
  loginName: z.string().max(256).optional(), credentials: credentialsSchema.optional()
}).strict().superRefine((account, context) => {
  const invalid = () => context.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid account envelope' });
  if (account.provider === 'offline' && account.credentials) invalid();
  if (account.provider === 'microsoft' && account.status === 'ready'
    && (!account.credentials?.microsoftClientId || account.credentials.expiresAt === undefined)) invalid();
  if (account.provider === 'authlib') {
    if (!account.serverUrl || !account.loginName || (account.status === 'ready' && !account.credentials?.clientToken)) invalid();
    try {
      const server = new URL(account.serverUrl ?? '');
      if (server.protocol !== 'https:' || server.username || server.password || server.search || server.hash) invalid();
    } catch { invalid(); }
  }
});
export const launcherAccountStateSchema = z.object({
  schemaVersion: z.literal(1), activeAccountId: z.string().uuid().optional(), accounts: z.array(storedLauncherAccountSchema).max(100)
}).strict();
export type StoredLauncherAccount = z.infer<typeof storedLauncherAccountSchema>;
export type LauncherAccountState = z.infer<typeof launcherAccountStateSchema>;
export const emptyAccountState = (): LauncherAccountState => ({ schemaVersion: 1, accounts: [] });
