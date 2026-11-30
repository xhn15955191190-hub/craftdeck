import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AsyncSafeStorageAdapter } from '../../desktop/openAiSecureCredentialStore.js';
import { LauncherAccountError } from '../../desktop/launcherAccountSchemas.js';
import { emptyAccountState, launcherAccountStateSchema, type LauncherAccountState } from './accountState.js';

export interface LauncherAccountVault {
  read(): Promise<LauncherAccountState>;
  write(state: LauncherAccountState, beforeCommit?: () => void): Promise<void>;
}

/** One encrypted envelope makes account/profile/active/token replacement atomic. */
export class EncryptedLauncherAccountVault implements LauncherAccountVault {
  private readonly directory: string;
  constructor(private readonly options: {
    storageDirectory: string; safeStorage: AsyncSafeStorageAdapter; platform?: NodeJS.Platform;
    rename?: (from: string, to: string) => Promise<void>;
  }) {
    if (!path.isAbsolute(options.storageDirectory)) throw new LauncherAccountError('ACCOUNT_INVALID_REQUEST');
    this.directory = path.resolve(options.storageDirectory);
  }
  private get file() { return path.join(this.directory, 'launcher-accounts.bin'); }

  private async assertStorage() {
    if (((this.options.platform ?? process.platform) === 'linux' && this.options.safeStorage.getSelectedStorageBackend() === 'basic_text')
      || !await this.options.safeStorage.isAsyncEncryptionAvailable()) throw new LauncherAccountError('ACCOUNT_STORAGE_UNAVAILABLE');
  }

  private async assertDirectory(create: boolean) {
    if (create) await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const directory = await fs.lstat(this.directory);
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw new LauncherAccountError('ACCOUNT_STORAGE_INVALID');
  }

  async read(): Promise<LauncherAccountState> {
    try {
      await this.assertDirectory(false);
      const stat = await fs.lstat(this.file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4 * 1024 * 1024) throw new LauncherAccountError('ACCOUNT_STORAGE_INVALID');
      await this.assertStorage();
      const encrypted = await fs.readFile(this.file);
      const decrypted = await this.options.safeStorage.decryptStringAsync(encrypted);
      const parsed = launcherAccountStateSchema.safeParse(JSON.parse(decrypted.result));
      if (!parsed.success) throw new LauncherAccountError('ACCOUNT_STORAGE_INVALID');
      const ids = new Set(parsed.data.accounts.map(account => account.id));
      if (ids.size !== parsed.data.accounts.length || (parsed.data.activeAccountId && !ids.has(parsed.data.activeAccountId))) {
        throw new LauncherAccountError('ACCOUNT_STORAGE_INVALID');
      }
      return parsed.data;
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return emptyAccountState();
      if (error instanceof LauncherAccountError) throw error;
      throw new LauncherAccountError('ACCOUNT_STORAGE_INVALID');
    }
  }

  async write(state: LauncherAccountState, beforeCommit?: () => void): Promise<void> {
    const temporary = path.join(this.directory, `launcher-accounts.${randomUUID()}.next`);
    try {
      await this.assertStorage();
      await this.assertDirectory(true);
      const serialized = JSON.stringify(launcherAccountStateSchema.parse(state));
      if (Buffer.byteLength(serialized, 'utf8') > 4 * 1024 * 1024) throw new LauncherAccountError('ACCOUNT_STORAGE_FAILED');
      const encrypted = await this.options.safeStorage.encryptStringAsync(serialized);
      const checked = await this.options.safeStorage.decryptStringAsync(encrypted);
      if (!encrypted.length || encrypted.length > 4 * 1024 * 1024 || encrypted.equals(Buffer.from(serialized)) || checked.result !== serialized) {
        throw new LauncherAccountError('ACCOUNT_STORAGE_FAILED');
      }
      const handle = await fs.open(temporary, 'wx', 0o600);
      try { await handle.writeFile(encrypted); await handle.sync(); } finally { await handle.close(); }
      beforeCommit?.();
      await (this.options.rename ?? fs.rename)(temporary, this.file);
    } catch (error) {
      if (error instanceof LauncherAccountError) throw error;
      throw new LauncherAccountError('ACCOUNT_STORAGE_FAILED');
    } finally { await fs.rm(temporary, { force: true }).catch(() => undefined); }
  }
}
