import React, { useEffect, useState } from 'react';
import { X } from '@phosphor-icons/react';
import type { LauncherAccountCatalog } from '../../../../../src/desktop/launcherAccountSchemas.js';
import type { CraftDeckApi } from '../api/launcherApi.js';
import { Badge, Button } from './UiPrimitives.js';

export function AccountDrawer({
  open,
  onClose,
  api,
  accounts,
  onChanged,
  onNotify
}: {
  open: boolean;
  onClose: () => void;
  api: CraftDeckApi;
  accounts: LauncherAccountCatalog | null;
  onChanged: () => Promise<void>;
  onNotify: (msg: string) => void;
}) {
  const [offlineName, setOfflineName] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  async function run(fn: () => Promise<unknown>, message?: string) {
    setBusy(true);
    try {
      await fn();
      await onChanged();
      if (message) onNotify(message);
    } catch (error) {
      onNotify(error instanceof Error ? error.message : '账号操作失败');
    } finally {
      setBusy(false);
    }
  }

  const trimmed = offlineName.trim();
  const nameValid = /^[A-Za-z0-9_]{1,16}$/.test(trimmed);
  const list = accounts?.accounts ?? [];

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
          <p className="cd-empty" style={{ margin: 0 }}>还没有账号。先在下面添加一个离线账号就能开玩。</p>
        ) : (
          <div className="cd-rows">
            {list.map((acct) => {
              const isActive = acct.id === accounts?.activeAccountId;
              return (
                <div key={acct.id} className="cd-row">
                  <div style={{ minWidth: 0 }}>
                    <div className="cd-cell-title truncate">{acct.profile.name}</div>
                    <div className="cd-cell-sub">
                      {acct.provider === 'microsoft' ? '微软正版' : acct.provider === 'authlib' ? acct.serverName || '外置登录' : '离线账号'}
                      {acct.status === 'needs_login' && <span style={{ color: 'var(--negative)' }}> · 需要重新登录</span>}
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 12, flex: 'none' }}>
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

        <form
          className="cd-panel cd-panel--well"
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
            <span>添加离线账号</span>
            <input
              className="cd-input"
              placeholder="角色名，例如 Steve"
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
            <Button type="submit" variant="primary" disabled={busy || !nameValid}>添加</Button>
          </div>
        </form>
      </aside>
    </div>
  );
}
