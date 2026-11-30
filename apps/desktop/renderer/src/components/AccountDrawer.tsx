import React, { useState } from 'react';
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

  if (!open) return null;

  async function addOffline() {
    const trimmed = offlineName.trim();
    if (!trimmed) return;
    setBusy(true);
    try {
      await api.accounts.addOffline({ name: trimmed });
      setOfflineName('');
      await onChanged();
      onNotify(`已添加并切换到离线账号 ${trimmed}`);
    } catch (error) {
      onNotify(error instanceof Error ? error.message : '添加账号失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="cd-drawer-backdrop" onClick={onClose} data-testid="account-drawer">
      <div className="cd-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="cd-row">
          <h2 style={{ margin: 0, fontSize: 16 }}>游戏账号</h2>
          <Button size="sm" onClick={onClose}>关闭</Button>
        </div>

        <div className="cd-list">
          {(accounts?.accounts ?? []).map((acct) => {
            const active = acct.id === accounts?.activeAccountId;
            return (
              <div key={acct.id} className="cd-list-item">
                <div className="cd-truncate">
                  <div style={{ fontWeight: 600 }}>{acct.profile.name}</div>
                  <div style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                    {acct.provider === 'microsoft' ? '微软正版' : acct.provider === 'authlib' ? acct.serverName || '外置登录' : '离线账号'}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                  {active ? (
                    <Badge tone="info">使用中</Badge>
                  ) : (
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        try {
                          await api.accounts.activate({ accountId: acct.id });
                          await onChanged();
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      切换
                    </Button>
                  )}
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        await api.accounts.forget({ accountId: acct.id });
                        await onChanged();
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    移除
                  </Button>
                </div>
              </div>
            );
          })}
          {!accounts?.accounts.length && (
            <p style={{ margin: 0, color: 'var(--ink-muted)', fontSize: 12.5 }}>
              暂未添加账号，可在下方快速创建离线账号。
            </p>
          )}
        </div>

        <div className="cd-card cd-card-compact" style={{ marginTop: 6 }}>
          <div style={{ fontWeight: 600, marginBottom: 8 }}>快速添加离线账号</div>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              className="cd-input"
              placeholder="玩家角色名（如 Steve）"
              value={offlineName}
              onChange={(e) => setOfflineName(e.target.value)}
              disabled={busy}
            />
            <Button variant="primary" disabled={busy || !offlineName.trim()} onClick={() => void addOffline()}>
              添加
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
