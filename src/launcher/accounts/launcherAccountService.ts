import { createHash, randomUUID } from 'node:crypto';
import type { AsyncSafeStorageAdapter } from '../../desktop/openAiSecureCredentialStore.js';
import {
  LauncherAccountError, launcherAccountAttemptRequestSchema, launcherAccountIdRequestSchema,
  launcherOfflineAccountRequestSchema, launcherResolveAccountRequestSchema, launcherYggdrasilLoginRequestSchema,
  launcherYggdrasilProfileRequestSchema,
  type LauncherAccountCatalog, type LauncherAccountProfile, type LauncherAccountSummary,
  type LauncherMicrosoftLoginStart, type LauncherOfflineAccountRequest, type LauncherResolvedIdentity,
  type LauncherYggdrasilLoginRequest, type LauncherYggdrasilLoginResult, type LauncherYggdrasilProfileRequest
} from '../../desktop/launcherAccountSchemas.js';
import { EncryptedLauncherAccountVault, type LauncherAccountVault } from './accountVault.js';
import type { LauncherAccountState, StoredLauncherAccount } from './accountState.js';

const MICROSOFT = 'https://login.microsoftonline.com/consumers/oauth2/v2.0';
const SCOPES = 'XboxLive.signin offline_access';
const MAX_ATTEMPTS = 8;
type JsonObject = Record<string, unknown>;
type Attempt = {
  id: string; provider: 'microsoft' | 'authlib'; controller: AbortController; expiresAt: number; committing: boolean;
  clientId?: string; deviceCode?: string; intervalSeconds?: number; complete?: Promise<LauncherAccountCatalog>;
  serverUrl?: string; serverName?: string; loginName?: string; accessToken?: string; clientToken?: string;
  profiles?: LauncherAccountProfile[];
  selectedProfileId?: string;
};
export type LauncherAccountServiceOptions = {
  storageDirectory?: string; safeStorage?: AsyncSafeStorageAdapter; vault?: LauncherAccountVault;
  microsoftClientId?: string; readMicrosoftClientId?: () => string | undefined;
  fetch?: typeof globalThis.fetch; now?: () => number;
  pollDelay?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
};

function object(value: unknown): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new LauncherAccountError('ACCOUNT_INVALID_RESPONSE');
  return value as JsonObject;
}
function text(value: unknown, max = 65536): string {
  if (typeof value !== 'string' || !value || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new LauncherAccountError('ACCOUNT_INVALID_RESPONSE');
  }
  return value;
}
function positive(value: unknown, maximum: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > maximum) throw new LauncherAccountError('ACCOUNT_INVALID_RESPONSE');
  return value;
}
function profile(value: unknown): LauncherAccountProfile {
  const data = object(value);
  return { id: normalizeProfileUuid(text(data.id, 36)), name: text(data.name, 64) };
}
export function normalizeProfileUuid(value: string): string {
  if (!/^(?:[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i.test(value)) throw new LauncherAccountError('ACCOUNT_INVALID_RESPONSE');
  const hex = value.replaceAll('-', '').toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(hex) || /^0{32}$/.test(hex)) throw new LauncherAccountError('ACCOUNT_INVALID_RESPONSE');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
export function offlinePlayerUuid(name: string): string {
  const hash = createHash('md5').update(`OfflinePlayer:${name}`, 'utf8').digest();
  hash[6] = (hash[6]! & 0x0f) | 0x30;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  return normalizeProfileUuid(hash.toString('hex'));
}
function httpsServer(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new LauncherAccountError('YGGDRASIL_HTTPS_REQUIRED'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new LauncherAccountError('YGGDRASIL_HTTPS_REQUIRED');
  return url;
}
function apiPath(server: string, suffix: string) { return `${server.replace(/\/+$/, '')}/${suffix}`; }
function parsed<T>(schema: { safeParse: (input: unknown) => { success: true; data: T } | { success: false } }, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new LauncherAccountError('ACCOUNT_INVALID_REQUEST');
  return result.data;
}
const defaultDelay = (milliseconds: number, signal: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
  if (signal.aborted) { reject(new LauncherAccountError('ACCOUNT_OPERATION_CANCELLED')); return; }
  const abort = () => { clearTimeout(timer); reject(new LauncherAccountError('ACCOUNT_OPERATION_CANCELLED')); };
  const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, milliseconds);
  signal.addEventListener('abort', abort, { once: true });
});

/** Main-owned service. Only getCatalog and login challenges are safe to send to renderer. */
export class LauncherAccountService {
  private readonly vault: LauncherAccountVault;
  private readonly fetch: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly delay: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  private state?: LauncherAccountState;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly attempts = new Map<string, Attempt>();
  private readonly refreshing = new Map<string, Promise<StoredLauncherAccount>>();
  private readonly refreshControllers = new Map<string, AbortController>();
  private readonly lifetime = new AbortController();

  constructor(private readonly options: LauncherAccountServiceOptions) {
    if (!options.vault && (!options.storageDirectory || !options.safeStorage)) throw new LauncherAccountError('ACCOUNT_INVALID_REQUEST');
    this.vault = options.vault ?? new EncryptedLauncherAccountVault({ storageDirectory: options.storageDirectory!, safeStorage: options.safeStorage! });
    this.fetch = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    this.delay = options.pollDelay ?? defaultDelay;
  }

  private serialized<T>(operation: () => Promise<T>): Promise<T> {
    const guarded = () => {
      if (this.lifetime.signal.aborted) throw new LauncherAccountError('ACCOUNT_OPERATION_CANCELLED');
      return operation();
    };
    const next = this.queue.then(guarded, guarded);
    this.queue = next.catch(() => undefined);
    return next;
  }
  private async load() { return this.state ??= await this.vault.read(); }
  private clientId(): string | undefined {
    const value = (this.options.readMicrosoftClientId ? this.options.readMicrosoftClientId() : this.options.microsoftClientId)?.trim();
    return value && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
      && !/^0+$/.test(value.replaceAll('-', '')) ? value : undefined;
  }
  private catalog(state: LauncherAccountState): LauncherAccountCatalog {
    return {
      accounts: state.accounts.map((account): LauncherAccountSummary => ({
        id: account.id, provider: account.provider, profile: { ...account.profile }, status:
          account.provider === 'microsoft' && account.credentials?.microsoftClientId !== this.clientId() ? 'needs_login' : account.status,
        ...(account.serverUrl ? { serverUrl: account.serverUrl } : {}), ...(account.serverName ? { serverName: account.serverName } : {}),
        updatedAt: account.updatedAt
      })),
      ...(state.activeAccountId ? { activeAccountId: state.activeAccountId } : {}),
      microsoft: { state: this.clientId() ? 'configured' : 'needs_configuration' }
    };
  }
  private async persist(next: LauncherAccountState, beforeCommit?: () => void) {
    await this.vault.write(next, () => {
      if (this.lifetime.signal.aborted) throw new LauncherAccountError('ACCOUNT_OPERATION_CANCELLED');
      beforeCommit?.();
    });
    this.state = next;
    return this.catalog(next);
  }
  getCatalog(): Promise<LauncherAccountCatalog> { return this.serialized(async () => this.catalog(await this.load())); }

  addOffline(request: LauncherOfflineAccountRequest): Promise<LauncherAccountCatalog> {
    const { name } = parsed(launcherOfflineAccountRequestSchema, request);
    return this.commitAccount({ provider: 'offline', profile: { id: offlinePlayerUuid(name), name } });
  }
  setActive(request: { accountId: string }): Promise<LauncherAccountCatalog> {
    const { accountId } = parsed(launcherAccountIdRequestSchema, request);
    return this.serialized(async () => {
      const state = await this.load();
      if (!state.accounts.some(account => account.id === accountId)) throw new LauncherAccountError('ACCOUNT_NOT_FOUND');
      return this.persist({ ...state, activeAccountId: accountId });
    });
  }

  private createAttempt(provider: Attempt['provider'], expiresAt: number, requestedId?: string): Attempt {
    if (this.lifetime.signal.aborted) throw new LauncherAccountError('ACCOUNT_OPERATION_CANCELLED');
    for (const attempt of this.attempts.values()) if (!attempt.committing && attempt.expiresAt <= this.now()) {
      attempt.controller.abort(); this.attempts.delete(attempt.id);
    }
    if (this.attempts.size >= MAX_ATTEMPTS) throw new LauncherAccountError('ACCOUNT_LIMIT_REACHED');
    if (requestedId && this.attempts.has(requestedId)) throw new LauncherAccountError('ACCOUNT_INVALID_REQUEST');
    const attempt: Attempt = { id: requestedId ?? randomUUID(), provider, controller: new AbortController(), expiresAt, committing: false };
    this.attempts.set(attempt.id, attempt);
    return attempt;
  }
  private assertAttempt(attempt: Attempt) {
    if (this.attempts.get(attempt.id) !== attempt || attempt.controller.signal.aborted) throw new LauncherAccountError('ACCOUNT_OPERATION_CANCELLED');
    if (this.now() >= attempt.expiresAt) {
      attempt.controller.abort(); this.attempts.delete(attempt.id);
      throw new LauncherAccountError('ACCOUNT_LOGIN_EXPIRED');
    }
    if (attempt.provider === 'microsoft' && attempt.clientId !== this.clientId()) throw new LauncherAccountError('MICROSOFT_CONFIGURATION_CHANGED');
  }
  cancelLogin(request: { attemptId: string }): { cancelled: boolean } {
    const { attemptId } = parsed(launcherAccountAttemptRequestSchema, request);
    const attempt = this.attempts.get(attemptId);
    if (!attempt || attempt.committing) return { cancelled: false };
    attempt.controller.abort(); this.attempts.delete(attemptId);
    return { cancelled: true };
  }

  async beginMicrosoftLogin(): Promise<LauncherMicrosoftLoginStart> {
    const clientId = this.clientId();
    if (!clientId) return { state: 'needs_configuration' };
    const response = await this.json(`${MICROSOFT}/devicecode`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: clientId, scope: SCOPES })
    });
    if (response.status !== 200) throw new LauncherAccountError('MICROSOFT_DEVICE_CODE_FAILED', response.status === 429 || response.status >= 500);
    const body = response.body;
    let verification: URL;
    try { verification = new URL(text(body.verification_uri, 2048)); }
    catch { throw new LauncherAccountError('ACCOUNT_INVALID_RESPONSE'); }
    if (verification.protocol !== 'https:' || verification.username || verification.password
      || !['microsoft.com', 'www.microsoft.com', 'login.microsoftonline.com', 'login.live.com'].includes(verification.hostname)) {
      throw new LauncherAccountError('ACCOUNT_INVALID_RESPONSE');
    }
    const expiresAt = this.now() + positive(body.expires_in, 1800) * 1000;
    const deviceCode = text(body.device_code);
    const userCode = text(body.user_code, 64);
    const intervalSeconds = body.interval === undefined ? 5 : positive(body.interval, 60);
    const attempt = this.createAttempt('microsoft', expiresAt);
    attempt.deviceCode = deviceCode;
    attempt.clientId = clientId;
    attempt.intervalSeconds = intervalSeconds;
    return { state: 'pending', attemptId: attempt.id, userCode, verificationUri: verification.href,
      expiresAt: new Date(expiresAt).toISOString(), intervalSeconds: attempt.intervalSeconds };
  }

  completeMicrosoftLogin(request: { attemptId: string }): Promise<LauncherAccountCatalog> {
    const { attemptId } = parsed(launcherAccountAttemptRequestSchema, request);
    const attempt = this.attempts.get(attemptId);
    if (!attempt || attempt.provider !== 'microsoft') return Promise.reject(new LauncherAccountError('ACCOUNT_LOGIN_NOT_FOUND'));
    attempt.complete ??= this.completeMicrosoft(attempt).finally(() => this.attempts.delete(attempt.id));
    return attempt.complete;
  }
  private async completeMicrosoft(attempt: Attempt): Promise<LauncherAccountCatalog> {
    while (true) {
      this.assertAttempt(attempt);
      if (this.clientId() !== attempt.clientId) throw new LauncherAccountError('MICROSOFT_CONFIGURATION_CHANGED');
      await this.delay(attempt.intervalSeconds! * 1000, attempt.controller.signal);
      this.assertAttempt(attempt);
      const response = await this.json(`${MICROSOFT}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: attempt.clientId!, device_code: attempt.deviceCode! })
      }, attempt.controller.signal);
      this.assertAttempt(attempt);
      if (response.status === 429 || response.status >= 500) {
        const retryAfter = Number(response.headers.get('retry-after'));
        if (Number.isFinite(retryAfter) && retryAfter > 0) attempt.intervalSeconds = Math.min(60, Math.max(attempt.intervalSeconds!, retryAfter));
        continue;
      }
      if (response.body.error === 'authorization_pending') continue;
      if (response.body.error === 'slow_down') { attempt.intervalSeconds = Math.min(60, attempt.intervalSeconds! + 5); continue; }
      if (response.body.error === 'authorization_declined' || response.body.error === 'access_denied') throw new LauncherAccountError('MICROSOFT_AUTHORIZATION_DECLINED');
      if (response.body.error === 'expired_token') throw new LauncherAccountError('ACCOUNT_LOGIN_EXPIRED');
      if (response.status !== 200) throw new LauncherAccountError('ACCOUNT_REAUTHENTICATION_REQUIRED');
      const account = await this.microsoftAccount(response.body, attempt.clientId!, attempt.controller.signal);
      return this.commitAccount(account, attempt);
    }
  }

  async loginYggdrasil(request: LauncherYggdrasilLoginRequest): Promise<LauncherYggdrasilLoginResult> {
    const input = parsed(launcherYggdrasilLoginRequestSchema, request);
    const requested = httpsServer(input.serverUrl);
    const attempt = this.createAttempt('authlib', this.now() + 5 * 60_000, input.attemptId);
    try {
      const discovered = await this.discoverYggdrasil(input.serverUrl, attempt.controller.signal);
      this.assertAttempt(attempt);
      // Discovery is credential-free. A different authority needs an explicit new user selection.
      if (new URL(discovered.serverUrl).origin !== requested.origin) throw new LauncherAccountError('YGGDRASIL_SERVER_CONFIRMATION_REQUIRED');
      const clientToken = randomUUID();
      const response = await this.json(apiPath(discovered.serverUrl, 'authserver/authenticate'), { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agent: { name: 'Minecraft', version: 1 }, username: input.username,
          password: input.password, clientToken, requestUser: true }) }, attempt.controller.signal);
      this.assertAttempt(attempt);
      if (response.status !== 200) throw new LauncherAccountError('YGGDRASIL_AUTHENTICATION_FAILED');
      const accessToken = text(response.body.accessToken);
      if (text(response.body.clientToken, 256) !== clientToken) throw new LauncherAccountError('ACCOUNT_INVALID_RESPONSE');
      const base = { provider: 'authlib' as const, serverUrl: discovered.serverUrl, serverName: discovered.serverName,
        loginName: input.username, credentials: { accessToken, clientToken } };
      if (response.body.selectedProfile) {
        const catalog = await this.commitAccount({ ...base, profile: profile(response.body.selectedProfile) }, attempt);
        this.attempts.delete(attempt.id);
        return { state: 'authenticated', catalog };
      }
      if (!Array.isArray(response.body.availableProfiles) || response.body.availableProfiles.length < 1 || response.body.availableProfiles.length > 32) {
        throw new LauncherAccountError('YGGDRASIL_PROFILE_REQUIRED');
      }
      const profiles = response.body.availableProfiles.map(profile);
      Object.assign(attempt, { serverUrl: base.serverUrl, serverName: base.serverName, loginName: base.loginName, accessToken, clientToken, profiles });
      return { state: 'profile_selection_required', attemptId: attempt.id, profiles: profiles.map(value => ({ ...value })), serverUrl: base.serverUrl };
    } catch (error) { this.attempts.delete(attempt.id); throw error; }
  }

  async discoverYggdrasil(requestedUrl: string, signal?: AbortSignal): Promise<{ serverUrl: string; serverName?: string }> {
    let url = httpsServer(requestedUrl);
    const visited = new Set<string>();
    const canonical = (value: URL) => value.href.replace(/\/+$/, '');
    for (let index = 0; index < 6; index++) {
      const key = canonical(url);
      if (visited.has(key)) throw new LauncherAccountError('YGGDRASIL_DISCOVERY_FAILED');
      visited.add(key);
      const response = await this.json(url.href, { method: 'GET' }, signal, true);
      const destination = response.headers.get('location');
      const ali = response.headers.get('x-authlib-injector-api-location');
      if (response.status >= 300 && response.status < 400 && destination) { url = httpsServer(new URL(destination, url).href); continue; }
      if (response.status !== 200) throw new LauncherAccountError('YGGDRASIL_DISCOVERY_FAILED');
      if (ali) {
        const next = httpsServer(new URL(ali, url).href);
        if (canonical(next) !== key) { url = next; continue; }
      }
      const meta = response.body.meta && typeof response.body.meta === 'object' ? object(response.body.meta) : {};
      const serverName = typeof meta.serverName === 'string' ? text(meta.serverName, 128) : undefined;
      return { serverUrl: key, ...(serverName ? { serverName } : {}) };
    }
    throw new LauncherAccountError('YGGDRASIL_DISCOVERY_FAILED');
  }

  async selectYggdrasilProfile(request: LauncherYggdrasilProfileRequest): Promise<LauncherAccountCatalog> {
    const input = parsed(launcherYggdrasilProfileRequestSchema, request);
    const attempt = this.attempts.get(input.attemptId);
    if (!attempt || attempt.provider !== 'authlib') throw new LauncherAccountError('ACCOUNT_LOGIN_NOT_FOUND');
    this.assertAttempt(attempt);
    const selected = attempt.profiles!.find(candidate => candidate.id === normalizeProfileUuid(input.profileId));
    if (!selected) throw new LauncherAccountError('YGGDRASIL_PROFILE_REQUIRED');
    if (attempt.complete) {
      if (attempt.selectedProfileId !== selected.id) throw new LauncherAccountError('ACCOUNT_INVALID_REQUEST');
      return attempt.complete;
    }
    attempt.selectedProfileId = selected.id;
    attempt.complete = this.completeYggdrasilProfile(attempt, selected).finally(() => this.attempts.delete(attempt.id));
    return attempt.complete;
  }

  private async completeYggdrasilProfile(attempt: Attempt, selected: LauncherAccountProfile): Promise<LauncherAccountCatalog> {
    const response = await this.json(apiPath(attempt.serverUrl!, 'authserver/refresh'), { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accessToken: attempt.accessToken, clientToken: attempt.clientToken, selectedProfile: { id: selected.id.replaceAll('-', ''), name: selected.name }, requestUser: true })
    }, attempt.controller.signal);
    this.assertAttempt(attempt);
    if (response.status !== 200) throw new LauncherAccountError('YGGDRASIL_AUTHENTICATION_FAILED');
    const received = profile(response.body.selectedProfile);
    if (received.id !== selected.id || text(response.body.clientToken, 256) !== attempt.clientToken) throw new LauncherAccountError('ACCOUNT_INVALID_RESPONSE');
    return this.commitAccount({ provider: 'authlib', profile: received, serverUrl: attempt.serverUrl, serverName: attempt.serverName,
      loginName: attempt.loginName, credentials: { accessToken: text(response.body.accessToken), clientToken: attempt.clientToken } }, attempt);
  }

  private async commitAccount(input: Pick<StoredLauncherAccount, 'provider' | 'profile'> & Partial<StoredLauncherAccount>, attempt?: Attempt): Promise<LauncherAccountCatalog> {
    return this.serialized(async () => {
      const state = await this.load();
      if (attempt) this.assertAttempt(attempt);
      const previous = state.accounts.find(account => account.provider === input.provider && account.profile.id === input.profile.id
        && account.serverUrl === input.serverUrl && account.loginName === input.loginName);
      if (!previous && state.accounts.length >= 100) throw new LauncherAccountError('ACCOUNT_LIMIT_REACHED');
      const account: StoredLauncherAccount = { ...input, id: previous?.id ?? randomUUID(), provider: input.provider, profile: { ...input.profile },
        revision: (previous?.revision ?? 0) + 1, status: 'ready', updatedAt: new Date(this.now()).toISOString() };
      const next = { ...state, activeAccountId: account.id, accounts: [...state.accounts.filter(value => value.id !== account.id), account] };
      return this.persist(next, attempt ? () => { this.assertAttempt(attempt); attempt.committing = true; } : undefined);
    });
  }

  private async microsoftAccount(oauth: JsonObject, clientId: string, signal: AbortSignal): Promise<Pick<StoredLauncherAccount, 'provider' | 'profile' | 'credentials'>> {
    const oauthToken = text(oauth.access_token);
    const xbl = await this.json('https://user.auth.xboxlive.com/user/authenticate', { method: 'POST', headers: { 'content-type': 'application/json', 'x-xbl-contract-version': '1' },
      body: JSON.stringify({ Properties: { AuthMethod: 'RPS', SiteName: 'user.auth.xboxlive.com', RpsTicket: `d=${oauthToken}` }, RelyingParty: 'http://auth.xboxlive.com', TokenType: 'JWT' }) }, signal);
    if (xbl.status !== 200) throw new LauncherAccountError('MICROSOFT_XSTS_FAILED');
    const xsts = await this.json('https://xsts.auth.xboxlive.com/xsts/authorize', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ Properties: { SandboxId: 'RETAIL', UserTokens: [text(xbl.body.Token)] }, RelyingParty: 'rp://api.minecraftservices.com/', TokenType: 'JWT' }) }, signal);
    if (xsts.status !== 200) {
      if (xsts.body.XErr === 2148916233) throw new LauncherAccountError('MICROSOFT_XBOX_PROFILE_REQUIRED');
      if ([2148916235, 2148916236, 2148916237, 2148916238].includes(Number(xsts.body.XErr))) throw new LauncherAccountError('MICROSOFT_FAMILY_ACTION_REQUIRED');
      throw new LauncherAccountError('MICROSOFT_XSTS_FAILED');
    }
    const claims = object(xsts.body.DisplayClaims);
    if (!Array.isArray(claims.xui) || claims.xui.length !== 1) throw new LauncherAccountError('ACCOUNT_INVALID_RESPONSE');
    const user = object(claims.xui[0]);
    const uhs = text(user.uhs, 64);
    const minecraft = await this.json('https://api.minecraftservices.com/authentication/login_with_xbox', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identityToken: `XBL3.0 x=${uhs};${text(xsts.body.Token)}` }) }, signal);
    if (minecraft.status !== 200) {
      if (minecraft.status === 403 && /invalid app registration/i.test(String(minecraft.body.error ?? '') + String(minecraft.body.errorMessage ?? ''))) {
        throw new LauncherAccountError('MICROSOFT_APP_NOT_APPROVED');
      }
      throw new LauncherAccountError(minecraft.status >= 500 || minecraft.status === 429 ? 'ACCOUNT_NETWORK_ERROR' : 'ACCOUNT_REAUTHENTICATION_REQUIRED', minecraft.status >= 500 || minecraft.status === 429);
    }
    const accessToken = text(minecraft.body.access_token);
    const headers = { Authorization: `Bearer ${accessToken}` };
    const ownership = await this.json('https://api.minecraftservices.com/entitlements/mcstore', { headers }, signal);
    if (ownership.status !== 200) {
      const transient = ownership.status >= 500 || ownership.status === 429;
      throw new LauncherAccountError(transient ? 'ACCOUNT_NETWORK_ERROR' : 'ACCOUNT_REAUTHENTICATION_REQUIRED', transient);
    }
    if (!Array.isArray(ownership.body.items) || !ownership.body.items.some(item => item && typeof item === 'object'
      && ['game_minecraft', 'product_minecraft'].includes(String((item as JsonObject).name)))) throw new LauncherAccountError('MICROSOFT_GAME_NOT_OWNED');
    const gameProfile = await this.json('https://api.minecraftservices.com/minecraft/profile', { headers }, signal);
    if (gameProfile.status === 404) throw new LauncherAccountError('MICROSOFT_PROFILE_REQUIRED');
    if (gameProfile.status !== 200) {
      const transient = gameProfile.status >= 500 || gameProfile.status === 429;
      throw new LauncherAccountError(transient ? 'ACCOUNT_NETWORK_ERROR' : 'ACCOUNT_REAUTHENTICATION_REQUIRED', transient);
    }
    return { provider: 'microsoft', profile: profile(gameProfile.body), credentials: {
      accessToken, microsoftClientId: clientId, expiresAt: this.now() + positive(minecraft.body.expires_in, 7 * 24 * 3600) * 1000,
      ...(typeof oauth.refresh_token === 'string' ? { refreshToken: text(oauth.refresh_token) } : {}),
      ...(typeof user.xid === 'string' ? { xuid: text(user.xid, 64) } : {})
    } };
  }

  refresh(request: { accountId: string }): Promise<LauncherAccountCatalog> {
    const { accountId } = parsed(launcherAccountIdRequestSchema, request);
    return this.refreshAccount(accountId, true).then(() => this.getCatalog());
  }
  private refreshAccount(accountId: string, force: boolean): Promise<StoredLauncherAccount> {
    const prior = this.refreshing.get(accountId);
    if (prior) return prior;
    const operation = this.performRefresh(accountId, force).finally(() => { this.refreshing.delete(accountId); this.refreshControllers.delete(accountId); });
    this.refreshing.set(accountId, operation);
    return operation;
  }
  private async performRefresh(accountId: string, force: boolean): Promise<StoredLauncherAccount> {
    const account = await this.serialized(async () => {
      const stored = (await this.load()).accounts.find(candidate => candidate.id === accountId);
      if (!stored) throw new LauncherAccountError('ACCOUNT_NOT_FOUND');
      return structuredClone(stored);
    });
    if (account.provider === 'offline') return account;
    if (account.status === 'needs_login' || !account.credentials) throw new LauncherAccountError('ACCOUNT_REAUTHENTICATION_REQUIRED');
    const controller = new AbortController();
    this.refreshControllers.set(accountId, controller);
    try {
      let updated: Partial<StoredLauncherAccount>;
      if (account.provider === 'microsoft') {
        const clientId = this.clientId();
        if (!clientId) throw new LauncherAccountError('MICROSOFT_CLIENT_ID_REQUIRED');
        if (clientId !== account.credentials.microsoftClientId) throw new LauncherAccountError('MICROSOFT_CONFIGURATION_CHANGED');
        if (!force && account.credentials.expiresAt! > this.now() + 120_000) return account;
        if (!account.credentials.refreshToken) throw new LauncherAccountError('ACCOUNT_REAUTHENTICATION_REQUIRED');
        const oauth = await this.json(`${MICROSOFT}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, refresh_token: account.credentials.refreshToken, scope: SCOPES }) }, controller.signal);
        if (oauth.status !== 200) throw new LauncherAccountError(oauth.status >= 500 || oauth.status === 429 ? 'ACCOUNT_NETWORK_ERROR' : 'ACCOUNT_REAUTHENTICATION_REQUIRED', oauth.status >= 500 || oauth.status === 429);
        updated = await this.microsoftAccount({ ...oauth.body, refresh_token: oauth.body.refresh_token ?? account.credentials.refreshToken }, clientId, controller.signal);
        if (updated.profile?.id !== account.profile.id) throw new LauncherAccountError('ACCOUNT_REAUTHENTICATION_REQUIRED');
      } else {
        if (!force) {
          const valid = await this.json(apiPath(account.serverUrl!, 'authserver/validate'), { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ accessToken: account.credentials.accessToken, clientToken: account.credentials.clientToken }) }, controller.signal);
          if (valid.status === 204) return account;
          if (valid.status >= 500 || valid.status === 429) throw new LauncherAccountError('ACCOUNT_NETWORK_ERROR', true);
        }
        const renewed = await this.json(apiPath(account.serverUrl!, 'authserver/refresh'), { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ accessToken: account.credentials.accessToken, clientToken: account.credentials.clientToken, requestUser: true }) }, controller.signal);
        if (renewed.status !== 200) throw new LauncherAccountError(renewed.status >= 500 || renewed.status === 429 ? 'ACCOUNT_NETWORK_ERROR' : 'ACCOUNT_REAUTHENTICATION_REQUIRED', renewed.status >= 500 || renewed.status === 429);
        const received = profile(renewed.body.selectedProfile);
        if (received.id !== account.profile.id || text(renewed.body.clientToken, 256) !== account.credentials.clientToken) throw new LauncherAccountError('ACCOUNT_REAUTHENTICATION_REQUIRED');
        updated = { profile: received, credentials: { accessToken: text(renewed.body.accessToken), clientToken: account.credentials.clientToken } };
      }
      return this.serialized(async () => {
        const state = await this.load();
        const current = state.accounts.find(candidate => candidate.id === accountId);
        if (controller.signal.aborted || !current || current.revision !== account.revision) throw new LauncherAccountError('ACCOUNT_OPERATION_CANCELLED');
        const next = { ...current, ...updated, status: 'ready' as const, revision: current.revision + 1, updatedAt: new Date(this.now()).toISOString() };
        await this.persist({ ...state, accounts: state.accounts.map(value => value.id === accountId ? next : value) }, () => {
          if (controller.signal.aborted) throw new LauncherAccountError('ACCOUNT_OPERATION_CANCELLED');
          if (account.provider === 'microsoft' && this.clientId() !== account.credentials!.microsoftClientId) throw new LauncherAccountError('MICROSOFT_CONFIGURATION_CHANGED');
        });
        return next;
      });
    } catch (error) {
      if (error instanceof LauncherAccountError && ['ACCOUNT_REAUTHENTICATION_REQUIRED', 'MICROSOFT_CONFIGURATION_CHANGED', 'MICROSOFT_GAME_NOT_OWNED'].includes(error.code)) {
        await this.serialized(async () => {
          const state = await this.load();
          const current = state.accounts.find(value => value.id === accountId);
          if (current && current.revision === account.revision && !controller.signal.aborted) await this.persist({ ...state,
            accounts: state.accounts.map(value => value.id === accountId ? { ...value, status: 'needs_login', credentials: undefined,
              revision: value.revision + 1, updatedAt: new Date(this.now()).toISOString() } : value) });
        });
      }
      throw error;
    }
  }

  /** Local logout is guaranteed even if the remote server is unavailable; no credential is returned. */
  forget(request: { accountId: string }): Promise<LauncherAccountCatalog> {
    const { accountId } = parsed(launcherAccountIdRequestSchema, request);
    this.refreshControllers.get(accountId)?.abort();
    // A pending sign-in can refer to the account before its profile becomes known.
    // Forgetting cancels pending sign-ins so they cannot silently re-add it later.
    for (const attempt of this.attempts.values()) if (!attempt.committing) {
      attempt.controller.abort(); this.attempts.delete(attempt.id);
    }
    return this.serialized(async () => {
      const state = await this.load();
      const remaining = state.accounts.filter(account => account.id !== accountId);
      return this.persist({ ...state, accounts: remaining, activeAccountId: state.activeAccountId === accountId ? undefined : state.activeAccountId });
    });
  }

  /** Call at main-process shutdown; cancellation cannot commit a staged login later. */
  dispose(): void {
    this.lifetime.abort();
    for (const attempt of this.attempts.values()) attempt.controller.abort();
    this.attempts.clear();
    for (const controller of this.refreshControllers.values()) controller.abort();
  }

  /** MAIN-PRIVATE: this result contains credentials and MUST NOT cross IPC. */
  async resolveLaunchIdentity(request: { accountId?: string } = {}): Promise<LauncherResolvedIdentity> {
    const input = parsed(launcherResolveAccountRequestSchema, request);
    const id = input.accountId ?? (await this.getCatalog()).activeAccountId;
    if (!id) throw new LauncherAccountError('ACCOUNT_NOT_FOUND');
    const account = await this.refreshAccount(id, false);
    await this.serialized(async () => {
      const current = (await this.load()).accounts.find(value => value.id === id);
      if (!current || current.revision !== account.revision) throw new LauncherAccountError('ACCOUNT_OPERATION_CANCELLED');
    });
    if (account.provider === 'offline') return { kind: 'offline', playerName: account.profile.name, uuid: account.profile.id, accessToken: 'offline' };
    if (!account.credentials) throw new LauncherAccountError('ACCOUNT_REAUTHENTICATION_REQUIRED');
    return { kind: account.provider, playerName: account.profile.name, uuid: account.profile.id, accessToken: account.credentials.accessToken,
      ...(account.provider === 'microsoft' ? { clientId: account.credentials.microsoftClientId, xuid: account.credentials.xuid }
        : { authServer: account.serverUrl, requiresAuthlibInjector: true as const }) };
  }

  private async json(url: string, init: RequestInit, signal?: AbortSignal, allowRedirect = false): Promise<{ status: number; body: JsonObject; headers: Headers }> {
    const cancelled = () => signal?.aborted || this.lifetime.signal.aborted;
    if (cancelled()) throw new LauncherAccountError('ACCOUNT_OPERATION_CANCELLED');
    let response: Response;
    try {
      const timed = AbortSignal.timeout(20_000);
      response = await this.fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.any([this.lifetime.signal, timed, ...(signal ? [signal] : [])]) });
      if (cancelled()) throw new LauncherAccountError('ACCOUNT_OPERATION_CANCELLED');
      if (response.status >= 300 && response.status < 400) {
        if (allowRedirect) return { status: response.status, body: {}, headers: response.headers };
        throw new LauncherAccountError('ACCOUNT_INVALID_RESPONSE');
      }
      if (allowRedirect && response.headers.get('x-authlib-injector-api-location')
        && new URL(response.headers.get('x-authlib-injector-api-location')!, url).href.replace(/\/+$/, '') !== new URL(url).href.replace(/\/+$/, '')) {
        await response.body?.cancel();
        return { status: response.status, body: {}, headers: response.headers };
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      const reader = response.body?.getReader();
      if (reader) try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          size += chunk.value.byteLength;
          if (size > 1024 * 1024) { await reader.cancel(); throw new LauncherAccountError('ACCOUNT_INVALID_RESPONSE'); }
          chunks.push(chunk.value);
        }
      } finally { reader.releaseLock(); }
      const raw = Buffer.concat(chunks).toString('utf8');
      if (cancelled()) throw new LauncherAccountError('ACCOUNT_OPERATION_CANCELLED');
      if (Buffer.byteLength(raw, 'utf8') > 1024 * 1024) throw new LauncherAccountError('ACCOUNT_INVALID_RESPONSE');
      const body = raw ? object(JSON.parse(raw)) : {};
      return { status: response.status, body, headers: response.headers };
    } catch (error) {
      if (cancelled()) throw new LauncherAccountError('ACCOUNT_OPERATION_CANCELLED');
      if (error instanceof LauncherAccountError) throw error;
      if (error instanceof SyntaxError) throw new LauncherAccountError('ACCOUNT_INVALID_RESPONSE');
      throw new LauncherAccountError('ACCOUNT_NETWORK_ERROR', true);
    }
  }
}
