import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import type { AsyncSafeStorageAdapter } from '../desktop/openAiSecureCredentialStore.js';
import { ContentError } from './content/contentHttp.js';
import { writeJson } from './content/contentCoordinator.js';

const settingsSchema = z.object({ microsoftClientId: z.string().max(100).default('') }).strict();
export const launcherIntegrationPatchSchema = z.object({ microsoftClientId: z.string().trim().max(100).optional(),
  curseForgeApiKey: z.string().trim().min(1).max(4096).nullable().optional() }).strict();
export type LauncherIntegrationStatus = { microsoftClientId: string; curseForgeConfigured: boolean; secureStorageAvailable: boolean };
export class LauncherIntegrations {
  private current = settingsSchema.parse({});
  private initialization?: Promise<void>;
  private writing: Promise<unknown> = Promise.resolve();
  constructor(private readonly directory: string, private readonly storage: AsyncSafeStorageAdapter, private readonly platform: NodeJS.Platform = process.platform) {
    if (!path.isAbsolute(directory)) throw new TypeError('Launcher integrations require an absolute directory.');
  }
  initialize(): Promise<void> { return this.initialization ??= this.load(); }
  private async load() {
    try { this.current = settingsSchema.parse(JSON.parse(await fs.readFile(path.join(this.directory, 'settings.json'), 'utf8'))); }
    catch (error) { if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw new ContentError('launcher_settings_invalid', '启动器接口设置无法读取。'); }
  }
  readMicrosoftClientId = (): string => this.current.microsoftClientId;
  async getStatus(): Promise<LauncherIntegrationStatus> {
    await this.initialize(); let configured = false;
    try { const stat = await fs.lstat(this.keyPath()); configured = stat.isFile() && !stat.isSymbolicLink(); } catch (error) { if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error; }
    return { microsoftClientId: this.current.microsoftClientId, curseForgeConfigured: configured, secureStorageAvailable: await this.available() };
  }
  configure(input: z.infer<typeof launcherIntegrationPatchSchema>): Promise<LauncherIntegrationStatus> {
    const parsed = launcherIntegrationPatchSchema.parse(input);
    const operation = this.writing.catch(() => {}).then(async () => {
      await this.initialize();
      if (parsed.microsoftClientId && !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(parsed.microsoftClientId)) {
        throw new ContentError('microsoft_client_id_invalid', '微软应用 ID 格式不正确。');
      }
      if (parsed.curseForgeApiKey !== undefined) {
        if (parsed.curseForgeApiKey === null) await fs.rm(this.keyPath(), { force: true });
        else {
          if (!await this.available() || /[\u0000-\u001f\u007f]/.test(parsed.curseForgeApiKey)) throw new ContentError('launcher_secure_storage_unavailable', '系统安全存储不可用，无法保存接口密钥。');
          const cipher = await this.storage.encryptStringAsync(parsed.curseForgeApiKey);
          if (!cipher.length || cipher.equals(Buffer.from(parsed.curseForgeApiKey))) throw new ContentError('launcher_secure_storage_failed', '接口密钥未能安全加密。');
          if ((await this.storage.decryptStringAsync(cipher)).result !== parsed.curseForgeApiKey) throw new ContentError('launcher_secure_storage_failed', '接口密钥加密校验失败。');
          await fs.mkdir(this.directory, { recursive: true });
          const temporary = `${this.keyPath()}.${randomUUID()}.next`;
          try { await fs.writeFile(temporary, cipher, { mode: 0o600, flag: 'wx' }); await fs.rename(temporary, this.keyPath()); }
          finally { await fs.rm(temporary, { force: true }); }
        }
      }
      if (parsed.microsoftClientId !== undefined) {
        const next = { microsoftClientId: parsed.microsoftClientId };
        await writeJson(path.join(this.directory, 'settings.json'), next); this.current = next;
      }
      return this.getStatus();
    });
    this.writing = operation; return operation;
  }
  readCurseForgeKey = async (): Promise<string | undefined> => {
    await this.initialize();
    try {
      const stat = await fs.lstat(this.keyPath());
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32768 || !await this.available()) throw new Error();
      return (await this.storage.decryptStringAsync(await fs.readFile(this.keyPath()))).result;
    } catch (error) { if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined;
      throw new ContentError('launcher_secure_storage_unavailable', '无法读取资源服务的安全凭据，请重新配置。'); }
  };
  private keyPath() { return path.join(this.directory, 'curseforge-key.bin'); }
  private async available() { return (this.platform !== 'linux' || this.storage.getSelectedStorageBackend() !== 'basic_text') && this.storage.isAsyncEncryptionAvailable(); }
}
