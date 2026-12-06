import React, { useEffect, useRef, useState } from 'react';
import { ArrowSquareOut, Copy, X } from '@phosphor-icons/react';
import type {
  LauncherAccountCatalog,
  LauncherAccountProfile,
  LauncherMicrosoftLoginStart
} from '../../../../../src/desktop/launcherAccountSchemas.js';
import type { CraftDeckApi } from '../api/launcherApi.js';
import { formatErrorMessage } from '../errors.js';
import { PlayerAvatar } from './PlayerAvatar.js';
import { Badge, Button, Segment } from './UiPrimitives.js';

type AddTab = 'offline' | 'microsoft' | 'authlib';
type PendingMs = Extract<LauncherMicrosoftLoginStart, { state: 'pending' }>;

export function AccountDrawer({
  open,
  onClose,
  onOpenSettings,
  api,
  accounts,
  activeSkinDataUrl,
  minecraftRoot,
  selectedVersionId,
  onSkinChanged,
  onChanged,
  onNotify
}: {
  open: boolean;
  onClose: () => void;
  onOpenSettings?: () => void;
  api: CraftDeckApi;
  accounts: LauncherAccountCatalog | null;
  activeSkinDataUrl?: string;
  minecraftRoot?: string;
  selectedVersionId?: string;
  onSkinChanged?: () => Promise<void>;
  onChanged: () => Promise<void>;
  onNotify: (msg: string) => void;
}) {
  const [addTab, setAddTab] = useState<AddTab>('offline');
  const [offlineName, setOfflineName] = useState('');
  const [busy, setBusy] = useState(false);

  // Microsoft device-code flow
  const [msPending, setMsPending] = useState<PendingMs | null>(null);
  const msAttemptRef = useRef<string | null>(null);

  // Authlib-Injector (Yggdrasil) flow
  const [serverUrl, setServerUrl] = useState('');
  const [discovered, setDiscovered] = useState<{ serverUrl: string; serverName?: string } | null>(null);
  const [yggUser, setYggUser] = useState('');
  const [yggPass, setYggPass] = useState('');
  const [yggProfiles, setYggProfiles] = useState<{ attemptId: string; profiles: LauncherAccountProfile[] } | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!open && msAttemptRef.current) {
      const attemptId = msAttemptRef.current;
      msAttemptRef.current = null;
      setMsPending(null);
      void api.accounts.cancelLogin({ attemptId }).catch(() => undefined);
    }
  }, [open, api]);

  if (!open) return null;

  async function run(fn: () => Promise<unknown>, message?: string) {
    setBusy(true);
    try {
      await fn();
      await onChanged();
      if (message) onNotify(message);
    } catch (error) {
      onNotify(formatErrorMessage(error, '账号操作失败'));
    } finally {
      setBusy(false);
    }
  }

  async function startMicrosoftLogin() {
    setBusy(true);
    try {
      const start = await api.accounts.beginMicrosoft();
      if (start.state === 'needs_configuration') {
        onNotify('请先在「设置 → 外部服务」中填写微软 Client ID');
        setBusy(false);
        return;
      }
      setMsPending(start);
      msAttemptRef.current = start.attemptId;
      try {
        await navigator.clipboard.writeText(start.userCode);
        onNotify('已复制设备码，请在打开的网页中完成授权');
      } catch {
        onNotify('请在验证网页中输入设备码完成授权');
      }
      void api.openExternalHttps(start.verificationUri).catch(() => undefined);
      await api.accounts.completeMicrosoft({ attemptId: start.attemptId });
      if (msAttemptRef.current === start.attemptId) {
        msAttemptRef.current = null;
        setMsPending(null);
        await onChanged();
        onNotify('微软正版账号已登录');
      }
    } catch (error) {
      if (msAttemptRef.current) {
        msAttemptRef.current = null;
        setMsPending(null);
      }
      onNotify(formatErrorMessage(error, '微软登录失败'));
    } finally {
      setBusy(false);
    }
  }

  async function cancelMicrosoftLogin() {
    const attemptId = msAttemptRef.current;
    msAttemptRef.current = null;
    setMsPending(null);
    if (attemptId) {
      await api.accounts.cancelLogin({ attemptId }).catch(() => undefined);
      onNotify('已取消微软登录');
    }
  }

  async function discoverAuthlibServer() {
    const url = serverUrl.trim();
    if (!url) return;
    setBusy(true);
    try {
      const info = await api.accounts.discoverServer({ serverUrl: url });
      setDiscovered(info);
      setYggProfiles(null);
      onNotify(`已识别服务器：${info.serverName || info.serverUrl}`);
    } catch (error) {
      setDiscovered(null);
      onNotify(formatErrorMessage(error, '无法识别外置登录服务器'));
    } finally {
      setBusy(false);
    }
  }

  async function submitAuthlibLogin() {
    if (!discovered || !yggUser.trim() || !yggPass) return;
    setBusy(true);
    try {
      const res = await api.accounts.loginServer({
        serverUrl: discovered.serverUrl,
        username: yggUser.trim(),
        password: yggPass
      });
      setYggPass('');
      if (res.state === 'profile_selection_required') {
        setYggProfiles({ attemptId: res.attemptId, profiles: res.profiles });
        onNotify('请选择要使用的游戏角色');
      } else {
        setYggProfiles(null);
        setYggUser('');
        await onChanged();
        onNotify('外置账号已登录');
      }
    } catch (error) {
      onNotify(formatErrorMessage(error, '外置登录失败'));
    } finally {
      setBusy(false);
    }
  }

  const trimmed = offlineName.trim();
  const nameValid = /^[A-Za-z0-9_]{1,16}$/.test(trimmed);
  const list = accounts?.accounts ?? [];
  const activeAccount = list.find((a) => a.id === accounts?.activeAccountId);
  const msConfigured = accounts?.microsoft.state === 'configured';

  async function pickOfflineSkin() {
    if (!activeAccount || !api.skins) return;
    const pngPath = await api.dialogs.selectFile([{ name: 'Minecraft 皮肤 (.png)', extensions: ['png'] }]);
    if (!pngPath) return;
    setBusy(true);
    try {
      await api.skins.setOffline({ accountId: activeAccount.id, sourcePngPath: pngPath });
      await onSkinChanged?.();
      onNotify('已绑定本地皮肤并更新头像');
    } catch (error) {
      onNotify(formatErrorMessage(error, '加载皮肤失败'));
    } finally {
      setBusy(false);
    }
  }

  async function applyOfflineSkinToInstance() {
    if (!activeAccount || !api.skins || !minecraftRoot || !selectedVersionId) {
      onNotify('请先选中一个游戏实例');
      return;
    }
    setBusy(true);
    try {
      await api.skins.applyOfflinePack({
        minecraftRoot,
        versionId: selectedVersionId,
        accountId: activeAccount.id,
        playerName: activeAccount.profile.name
      });
      onNotify(`已生成离线皮肤资源包并在 ${selectedVersionId} 中自动启用`);
    } catch (error) {
      onNotify(formatErrorMessage(error, '生成离线皮肤包失败'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="cd-drawer-backdrop" onClick={onClose} data-testid="account-drawer">
      <aside className="cd-drawer" role="dialog" aria-modal="true" aria-labelledby="account-drawer-title" onClick={(e) => e.stopPropagation()}>
        <div className="cd-panel-head" style={{ margin: 0 }}>
          <h2 className="cd-section-title" id="account-drawer-title">账号</h2>
          <button type="button" className="cd-win-btn" aria-label="关闭" onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        {list.length === 0 ? (
          <p className="cd-empty" style={{ margin: 0 }}>还没有账号。先在下面添加一个账号就能开玩。</p>
        ) : (
          <div className="cd-rows">
            {list.map((acct) => {
              const isActive = acct.id === accounts?.activeAccountId;
              return (
                <div key={acct.id} className="cd-row">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                    <PlayerAvatar name={acct.profile.name} skinDataUrl={isActive ? activeSkinDataUrl : undefined} size={30} />
                    <div style={{ minWidth: 0 }}>
                      <div className="cd-cell-title truncate">{acct.profile.name}</div>
                      <div className="cd-cell-sub">
                        {acct.provider === 'microsoft' ? '微软正版' : acct.provider === 'authlib' ? acct.serverName || '外置登录' : '离线账号'}
                        {acct.status === 'needs_login' && <span style={{ color: 'var(--negative)' }}> · 凭据已过期</span>}
                      </div>
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 12, flex: 'none' }}>
                    {acct.provider !== 'offline' && acct.status === 'needs_login' && (
                      <button
                        type="button"
                        className="cd-text-action"
                        disabled={busy}
                        onClick={() => void run(() => api.accounts.refresh({ accountId: acct.id }), `已刷新 ${acct.profile.name}`)}
                      >
                        刷新
                      </button>
                    )}
                    {isActive ? (
                      <Badge tone="accent">使用中</Badge>
                    ) : (
                      <button
                        type="button"
                        className="cd-text-action"
                        disabled={busy}
                        onClick={() => void run(() => api.accounts.activate({ accountId: acct.id }), `已切换到 ${acct.profile.name}`)}
                      >
                        切换
                      </button>
                    )}
                    <button
                      type="button"
                      className="cd-text-action"
                      style={{ color: 'var(--muted)' }}
                      disabled={busy}
                      onClick={() => void run(() => api.accounts.forget({ accountId: acct.id }), `已移除 ${acct.profile.name}`)}
                    >
                      移除
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {activeAccount && activeAccount.provider === 'offline' && api.skins && (
          <div className="cd-panel cd-panel--well" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <div>
                <div className="cd-cell-title">离线皮肤（{activeAccount.profile.name}）</div>
                <div className="cd-cell-sub">选本地 64×64 PNG 皮肤，头像立即生效，还可一键生成皮肤资源包</div>
              </div>
              <PlayerAvatar name={activeAccount.profile.name} skinDataUrl={activeSkinDataUrl} size={36} />
            </div>
            <div className="cd-actions" style={{ flexWrap: 'wrap' }}>
              <Button size="sm" disabled={busy} onClick={() => void pickOfflineSkin()}>
                {activeSkinDataUrl ? '更换皮肤 PNG' : '选择本地皮肤'}
              </Button>
              {activeSkinDataUrl && (
                <>
                  <Button size="sm" variant="primary" disabled={busy || !selectedVersionId} onClick={() => void applyOfflineSkinToInstance()}>
                    应用到当前实例
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void run(async () => {
                      await api.skins!.clearOffline({ accountId: activeAccount.id });
                      await onSkinChanged?.();
                    }, '已清除离线皮肤')}
                  >
                    清除
                  </Button>
                </>
              )}
            </div>
          </div>
        )}

        <div className="cd-panel cd-panel--well" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <Segment
            label="添加账号方式"
            value={addTab}
            onChange={(next) => setAddTab(next)}
            items={[
              { id: 'offline', label: '离线' },
              { id: 'microsoft', label: '微软正版' },
              { id: 'authlib', label: '外置登录' }
            ]}
          />

          {addTab === 'offline' && (
            <form
              style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
              onSubmit={(e) => {
                e.preventDefault();
                if (!nameValid) return;
                void run(async () => {
                  await api.accounts.addOffline({ name: trimmed });
                  setOfflineName('');
                }, `已添加并切换到 ${trimmed}`);
              }}
            >
              <label className="cd-field">
                <span>离线角色名</span>
                <input
                  className="cd-input"
                  placeholder="例如 Steve"
                  value={offlineName}
                  onChange={(e) => setOfflineName(e.target.value)}
                  disabled={busy}
                  aria-invalid={trimmed.length > 0 && !nameValid}
                />
                <span className="cd-field-help" style={trimmed.length > 0 && !nameValid ? { color: 'var(--negative)' } : undefined}>
                  1–16 位字母、数字或下划线。
                </span>
              </label>
              <div className="cd-actions">
                <Button type="submit" variant="primary" disabled={busy || !nameValid}>添加离线账号</Button>
              </div>
            </form>
          )}

          {addTab === 'microsoft' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }} data-testid="account-microsoft-panel">
              {!msConfigured ? (
                <>
                  <p className="cd-subline" style={{ margin: 0 }}>
                    微软正版登录需要先配置 Azure 应用的 Client ID。配置完成后会使用微软官方设备码流程授权，密码不会经过本软件。
                  </p>
                  {onOpenSettings && (
                    <div className="cd-actions">
                      <Button onClick={() => { onClose(); onOpenSettings(); }}>前往设置配置</Button>
                    </div>
                  )}
                </>
              ) : msPending ? (
                <>
                  <div className="cd-field">
                    <span>设备验证码</span>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <input className="cd-input code" readOnly value={msPending.userCode} aria-label="设备验证码" />
                      <Button
                        size="sm"
                        onClick={() => {
                          void navigator.clipboard.writeText(msPending.userCode).then(
                            () => onNotify('已复制设备验证码'),
                            () => onNotify('请手动复制输入框中的代码')
                          );
                        }}
                      >
                        <Copy size={14} />
                        <span>复制</span>
                      </Button>
                    </div>
                    <span className="cd-field-help">等待你在浏览器中完成授权…</span>
                  </div>
                  <div className="cd-actions">
                    <Button onClick={() => void api.openExternalHttps(msPending.verificationUri)}>
                      <ArrowSquareOut size={14} />
                      <span>打开验证页</span>
                    </Button>
                    <Button variant="ghost" onClick={() => void cancelMicrosoftLogin()}>取消</Button>
                  </div>
                </>
              ) : (
                <>
                  <p className="cd-subline" style={{ margin: 0 }}>
                    点击后会生成一次性设备码并打开微软验证页面，授权后自动完成登录。
                  </p>
                  <div className="cd-actions">
                    <Button variant="primary" disabled={busy} onClick={() => void startMicrosoftLogin()}>
                      开始微软登录
                    </Button>
                  </div>
                </>
              )}
            </div>
          )}

          {addTab === 'authlib' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }} data-testid="account-authlib-panel">
              <div className="cd-field">
                <span>验证服务器（Yggdrasil API）</span>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    className="cd-input code"
                    placeholder="https://littleskin.cn/api/yggdrasil"
                    value={serverUrl}
                    onChange={(e) => {
                      setServerUrl(e.target.value);
                      setDiscovered(null);
                      setYggProfiles(null);
                    }}
                    disabled={busy}
                  />
                  <Button disabled={busy || !serverUrl.trim()} onClick={() => void discoverAuthlibServer()}>
                    验证
                  </Button>
                </div>
                {discovered && (
                  <span className="cd-field-help">已连接：{discovered.serverName || discovered.serverUrl}</span>
                )}
              </div>

              {discovered && !yggProfiles && (
                <form
                  style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
                  onSubmit={(e) => {
                    e.preventDefault();
                    void submitAuthlibLogin();
                  }}
                >
                  <label className="cd-field">
                    <span>邮箱或用户名</span>
                    <input
                      className="cd-input"
                      autoComplete="username"
                      value={yggUser}
                      onChange={(e) => setYggUser(e.target.value)}
                      disabled={busy}
                    />
                  </label>
                  <label className="cd-field">
                    <span>密码</span>
                    <input
                      className="cd-input"
                      type="password"
                      autoComplete="current-password"
                      value={yggPass}
                      onChange={(e) => setYggPass(e.target.value)}
                      disabled={busy}
                    />
                  </label>
                  <div className="cd-actions">
                    <Button type="submit" variant="primary" disabled={busy || !yggUser.trim() || !yggPass}>
                      登录外置账号
                    </Button>
                  </div>
                </form>
              )}

              {yggProfiles && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div className="cd-cell-title">选择角色</div>
                  <div className="cd-rows">
                    {yggProfiles.profiles.map((p) => (
                      <div key={p.id} className="cd-row">
                        <span className="cd-cell-title truncate">{p.name}</span>
                        <button
                          type="button"
                          className="cd-text-action"
                          disabled={busy}
                          onClick={() =>
                            void run(async () => {
                              await api.accounts.chooseProfile({ attemptId: yggProfiles.attemptId, profileId: p.id });
                              setYggProfiles(null);
                              setYggUser('');
                            }, `已选择角色 ${p.name}`)
                          }
                        >
                          选择
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
