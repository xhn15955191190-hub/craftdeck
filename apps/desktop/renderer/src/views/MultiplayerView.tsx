import React, { useRef, useState } from 'react';
import { Copy, Play, PlugsConnected, Stop } from '@phosphor-icons/react';
import type { MultiplayerSnapshot } from '../../../../../src/multiplayer/stateMachine.js';
import type { LauncherSettings } from '../../../../../src/launcher/launcherSchemas.js';
import type { CraftDeckApi } from '../api/launcherApi.js';
import { Badge, Button } from '../components/UiPrimitives.js';

const PHASE_LABELS: Record<MultiplayerSnapshot['phase'], string> = {
  idle: '空闲',
  preparing_kernel: '准备联机内核',
  host_waiting_lan: '等待游戏「对局域网开放」',
  host_starting: '正在创建房间',
  hosting: '房主开房中',
  join_connecting: '正在建立联机通道',
  joined: '已连接至房间',
  stopping: '正在断开',
  error: '联机异常'
};

export function MultiplayerView({
  api,
  settings,
  snapshot,
  serverAddress,
  onNotify,
  onRefresh
}: {
  api: CraftDeckApi;
  settings: LauncherSettings;
  snapshot: MultiplayerSnapshot | null;
  serverAddress: { host: string; port: number } | null;
  onNotify: (msg: string) => void;
  onRefresh: () => Promise<void>;
}) {
  const [lanPort, setLanPort] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [busy, setBusy] = useState(false);
  const opEpochRef = useRef(0);

  async function runOp(fn: () => Promise<unknown>, successMsg?: string) {
    const myEpoch = (opEpochRef.current += 1);
    setBusy(true);
    try {
      await fn();
      if (opEpochRef.current === myEpoch && successMsg) onNotify(successMsg);
    } catch (error) {
      if (opEpochRef.current === myEpoch) {
        onNotify(error instanceof Error ? error.message : '联机操作失败');
      }
    } finally {
      if (opEpochRef.current === myEpoch) setBusy(false);
      await onRefresh();
    }
  }

  async function runStop() {
    opEpochRef.current += 1;
    try {
      await (snapshot?.role === 'guest' ? api.multiplayer.joinStop() : api.multiplayer.hostStop());
      onNotify('已停止联机会话');
    } catch (error) {
      onNotify(error instanceof Error ? error.message : '停止联机失败');
    } finally {
      setBusy(false);
      await onRefresh();
    }
  }

  async function copyInvite() {
    const res = await api.multiplayer.inviteCopy();
    try {
      await navigator.clipboard.writeText(res.inviteCode);
      onNotify('已复制邀请码');
    } catch {
      setInviteCode(res.inviteCode);
      onNotify('请手动复制输入框中的邀请码');
    }
  }

  async function joinAndLaunch() {
    const res = await api.multiplayer.joinStart({ inviteCode });
    if (res.serverAddress && settings.selectedVersionId) {
      await api.launcher.start({
        minecraftRoot: settings.minecraftRoot,
        javaPath: settings.javaPath,
        versionId: settings.selectedVersionId,
        serverHost: res.serverAddress.host,
        serverPort: res.serverAddress.port
      });
    }
  }

  const phaseText = snapshot ? PHASE_LABELS[snapshot.phase] : '准备中';

  return (
    <div className="cd-view" data-testid="view-multiplayer">
      <div className="cd-view-header">
        <div>
          <h1 className="cd-title">好友联机</h1>
          <p className="cd-subtitle">按需调用未修改陶瓦内核（Terracotta），游戏内对局域网开放即可自动生成邀请码。</p>
        </div>
        <Badge tone={snapshot?.phase === 'error' ? 'danger' : snapshot?.phase === 'idle' ? 'neutral' : 'info'}>
          {phaseText}
        </Badge>
      </div>

      <div className="cd-grid-2">
        <section className="cd-card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <h3 style={{ margin: 0, fontSize: 15 }}>我是房主</h3>
          <p style={{ margin: 0, fontSize: 12.5, color: 'var(--ink-muted)' }}>
            无需填写端口即可点击开房，随后在游戏暂停菜单点「对局域网开放」，启动器将自动识别端口。
          </p>
          <label>
            <div style={{ fontSize: 12, color: 'var(--ink-secondary)', marginBottom: 4 }}>指定端口（可选）</div>
            <input
              className="cd-input tabular"
              placeholder="例如 54321（留空自动探测）"
              value={lanPort}
              onChange={(e) => setLanPort(e.target.value)}
              disabled={busy}
            />
          </label>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button
              variant="primary"
              disabled={busy}
              onClick={() =>
                void runOp(
                  async () => {
                    const port = lanPort.trim() ? Number(lanPort.trim()) : undefined;
                    await api.multiplayer.hostStart({ lanPort: port, hostPlayerName: settings.playerName });
                  },
                  '已开启房主通道'
                )
              }
            >
              <PlugsConnected size={15} />
              <span>开房</span>
            </Button>
            {snapshot?.phase === 'host_waiting_lan' && lanPort.trim() && (
              <Button
                disabled={busy}
                onClick={() =>
                  void runOp(
                    () => api.multiplayer.hostContinue({ lanPort: Number(lanPort.trim()), hostPlayerName: settings.playerName }),
                    '已确认端口并继续开房'
                  )
                }
              >
                继续开房
              </Button>
            )}
            <Button onClick={() => void runStop()}>
              <Stop size={15} />
              <span>停止开房</span>
            </Button>
          </div>
          {snapshot?.inviteCode && (
            <div className="cd-list-item" style={{ background: 'var(--bg-surface-subtle)' }}>
              <span className="mono cd-truncate" style={{ fontWeight: 600 }}>{snapshot.inviteCode}</span>
              <Button size="sm" onClick={() => void copyInvite()}>
                <Copy size={14} />
                <span>复制</span>
              </Button>
            </div>
          )}
        </section>

        <section className="cd-card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <h3 style={{ margin: 0, fontSize: 15 }}>加入好友</h3>
          <p style={{ margin: 0, fontSize: 12.5, color: 'var(--ink-muted)' }}>
            粘贴好友发来的邀请码（可直接整段粘贴聊天消息），连接成功后自动启动并直连进入服务器。
          </p>
          <label>
            <div style={{ fontSize: 12, color: 'var(--ink-secondary)', marginBottom: 4 }}>邀请码</div>
            <input
              className="cd-input mono"
              placeholder="U/XXXX-XXXX-XXXX-XXXX"
              value={inviteCode}
              onChange={(e) => setInviteCode(e.target.value)}
              disabled={busy}
            />
          </label>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button variant="primary" disabled={busy} onClick={() => void runOp(joinAndLaunch, '已连接房间，正在准备启动游戏')}>
              <Play size={15} />
              <span>加入并启动</span>
            </Button>
            <Button onClick={() => void runStop()}>离开房间</Button>
          </div>
          {serverAddress && (
            <div className="cd-list-item" style={{ background: 'var(--bg-surface-subtle)' }}>
              <span className="mono">直连地址：{serverAddress.host}:{serverAddress.port}</span>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
