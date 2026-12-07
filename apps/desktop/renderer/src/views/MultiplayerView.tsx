import React, { useRef, useState } from 'react';
import { Copy, Headphones } from '@phosphor-icons/react';
import type { MultiplayerSnapshot } from '../../../../../src/multiplayer/stateMachine.js';
import type { LauncherSettings } from '../../../../../src/launcher/launcherSchemas.js';
import type { CraftDeckApi } from '../api/launcherApi.js';
import { formatErrorMessage } from '../errors.js';
import { shortPath } from '../format.js';
import type { VoiceRoomSnapshot } from '../voice/voiceRoomClient.js';
import { Badge, Button, type Tone } from '../components/UiPrimitives.js';

const PHASE_LABELS: Record<MultiplayerSnapshot['phase'], string> = {
  idle: '未连接',
  preparing_kernel: '正在准备联机组件',
  host_waiting_lan: '等待游戏对局域网开放',
  host_starting: '正在创建房间',
  hosting: '房间已开启',
  join_connecting: '正在连接房间',
  joined: '已加入房间',
  stopping: '正在断开',
  error: '联机出错'
};

function phaseTone(phase: MultiplayerSnapshot['phase'] | undefined): Tone {
  if (!phase || phase === 'idle') return 'neutral';
  if (phase === 'error') return 'negative';
  if (phase === 'host_waiting_lan') return 'warning';
  return 'accent';
}

export function MultiplayerView({
  api,
  settings,
  snapshot,
  serverAddress,
  voiceSnapshot,
  onOpenVoiceDrawer,
  onNotify,
  onRefresh
}: {
  api: CraftDeckApi;
  settings: LauncherSettings;
  snapshot: MultiplayerSnapshot | null;
  serverAddress: { host: string; port: number } | null;
  voiceSnapshot?: VoiceRoomSnapshot;
  onOpenVoiceDrawer?: (suggestedRoomCode?: string) => void;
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
        onNotify(formatErrorMessage(error, '联机操作失败'));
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
      onNotify('已断开联机');
    } catch (error) {
      onNotify(formatErrorMessage(error, '断开联机失败'));
    } finally {
      setBusy(false);
      await onRefresh();
    }
  }

  async function copyInvite() {
    const res = await api.multiplayer.inviteCopy();
    try {
      await navigator.clipboard.writeText(res.inviteCode);
      onNotify('邀请码已复制，发给好友即可');
    } catch {
      setInviteCode(res.inviteCode);
      onNotify('无法写入剪贴板，请手动复制邀请码');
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

  async function exportFriendSyncPack() {
    if (!settings.minecraftRoot || !settings.selectedVersionId) {
      onNotify('请先在首页选中当前要开黑的实例');
      return;
    }
    const outputPath = await api.dialogs.selectSaveMrpack(`${settings.selectedVersionId}-friends`);
    if (!outputPath) return;
    await runOp(async () => {
      const out = await api.instances.exportMrpack({
        minecraftRoot: settings.minecraftRoot,
        versionId: settings.selectedVersionId,
        outputPath,
        bundleAllOverrides: true,
        includeOptions: true
      });
      onNotify(`已导出开黑客户端同步包 ${shortPath(out.outputPath, 1)}（共 ${out.overrideFiles ?? 0} 个文件），发给好友拖入 CraftDeck 即可 1:1 同步`);
    });
  }

  const phase = snapshot?.phase;
  const role = snapshot?.role ?? 'none';
  const hostActive = role === 'host' && phase !== 'idle';
  const guestActive = role === 'guest' && phase !== 'idle';
  const portValid = !lanPort.trim() || /^\d{2,5}$/.test(lanPort.trim());

  return (
    <div className="cd-view" data-testid="view-multiplayer">
      <div className="cd-title-row">
        <div>
          <h1 className="cd-title">联机</h1>
          <p className="cd-subline">
            {snapshot?.phase === 'error' && snapshot.errorMessage
              ? snapshot.errorMessage
              : '和好友在同一个世界里玩，不需要公网 IP。'}
          </p>
        </div>
        <Badge tone={phaseTone(phase)}>{phase ? PHASE_LABELS[phase] : '准备中'}</Badge>
      </div>

      <div className="cd-grid-2 cd-grid-2--stretch">
        <section className="cd-panel" aria-labelledby="mp-host-title" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div>
            <h2 className="cd-section-title" id="mp-host-title">我是房主</h2>
            <p className="cd-subline">点开房后，在游戏暂停菜单里选「对局域网开放」，端口会自动识别。</p>
          </div>
          <label className="cd-field">
            <span>局域网端口（可选）</span>
            <input
              className="cd-input num"
              inputMode="numeric"
              placeholder="留空自动识别"
              value={lanPort}
              onChange={(e) => setLanPort(e.target.value)}
              disabled={busy || hostActive}
              aria-invalid={!portValid}
            />
            {!portValid && <span className="cd-field-help" style={{ color: 'var(--negative)' }}>端口应为 2–5 位数字</span>}
          </label>

          {snapshot?.inviteCode && role === 'host' && (
            <div className="cd-field">
              <span>邀请码</span>
              <div style={{ display: 'flex', gap: 8 }}>
                <input className="cd-input code" readOnly value={snapshot.inviteCode} aria-label="邀请码" />
                <Button onClick={() => void copyInvite()}>
                  <Copy size={15} />
                  <span>复制</span>
                </Button>
              </div>
            </div>
          )}

          <div className="cd-actions" style={{ marginTop: 'auto', flexWrap: 'wrap' }}>
            {settings.selectedVersionId && (
              <Button variant="ghost" disabled={busy} onClick={() => void exportFriendSyncPack()}>
                导出开黑同步包
              </Button>
            )}
            {hostActive ? (
              <>
                {phase === 'host_waiting_lan' && lanPort.trim() && portValid && (
                  <Button
                    variant="primary"
                    disabled={busy}
                    onClick={() =>
                      void runOp(
                        () => api.multiplayer.hostContinue({ lanPort: Number(lanPort.trim()), hostPlayerName: settings.playerName }),
                        '已使用指定端口继续开房'
                      )
                    }
                  >
                    用这个端口继续
                  </Button>
                )}
                <Button onClick={() => void runStop()}>关闭房间</Button>
              </>
            ) : (
              <Button
                variant="primary"
                disabled={busy || guestActive || !portValid}
                onClick={() =>
                  void runOp(async () => {
                    const port = lanPort.trim() ? Number(lanPort.trim()) : undefined;
                    await api.multiplayer.hostStart({ lanPort: port, hostPlayerName: settings.playerName });
                  }, '房间已创建，等待游戏对局域网开放')
                }
              >
                开房
              </Button>
            )}
          </div>
        </section>

        <section className="cd-panel" aria-labelledby="mp-join-title" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div>
            <h2 className="cd-section-title" id="mp-join-title">加入好友</h2>
            <p className="cd-subline">粘贴好友发来的邀请码，整段聊天消息也可以。连上后会用当前实例直接进入。</p>
          </div>
          <label className="cd-field">
            <span>邀请码</span>
            <input
              className="cd-input code"
              placeholder="U/XXXX-XXXX-XXXX-XXXX"
              value={inviteCode}
              onChange={(e) => setInviteCode(e.target.value)}
              disabled={busy || guestActive}
            />
          </label>

          {serverAddress && guestActive && (
            <dl style={{ margin: 0 }}>
              <div className="cd-kv">
                <dt>连接地址</dt>
                <dd className="code">{serverAddress.host}:{serverAddress.port}</dd>
              </div>
            </dl>
          )}

          <div className="cd-actions" style={{ marginTop: 'auto' }}>
            {guestActive ? (
              <Button onClick={() => void runStop()}>离开房间</Button>
            ) : (
              <Button
                variant="primary"
                disabled={busy || hostActive || !inviteCode.trim()}
                onClick={() => void runOp(joinAndLaunch, '已连接房间，正在启动游戏')}
              >
                加入并启动
              </Button>
            )}
            {busy && !guestActive && !hostActive && (
              <Button variant="ghost" onClick={() => void runStop()}>取消</Button>
            )}
          </div>
        </section>
      </div>

      {onOpenVoiceDrawer && (
        <section className="cd-panel" aria-labelledby="mp-voice-title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
          <div style={{ minWidth: 0 }}>
            <h2 className="cd-section-title" id="mp-voice-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Headphones size={17} />
              <span>开黑语音频道</span>
              {voiceSnapshot?.status === 'connected' && (
                <Badge tone="accent">{voiceSnapshot.roomCode} · {voiceSnapshot.peers.length + 1} 人</Badge>
              )}
            </h2>
            <p className="cd-subline" style={{ marginTop: 4 }}>
              内置轻量版 KOOK 语音频道，不挑 MC 版本、不用装语音模组，游戏切档或闪退时语音依然保持连通。
            </p>
          </div>
          <div className="cd-actions">
            <Button
              variant={voiceSnapshot?.status === 'connected' ? 'secondary' : 'primary'}
              onClick={() => onOpenVoiceDrawer(snapshot?.inviteCode || inviteCode.trim() || undefined)}
            >
              <Headphones size={15} />
              <span>
                {voiceSnapshot?.status === 'connected'
                  ? '打开语音面板'
                  : snapshot?.inviteCode || inviteCode.trim()
                    ? '按当前房间一键进麦'
                    : '创建或加入语音房'}
              </span>
            </Button>
          </div>
        </section>
      )}

      <section aria-labelledby="mp-steps-title">
        <h2 className="cd-section-title" id="mp-steps-title" style={{ marginBottom: 12 }}>第一次联机</h2>
        <div className="cd-strip" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }}>
          <div>
            <div className="cd-strip-label">房主</div>
            <div className="cd-strip-value" style={{ fontSize: 'var(--fs-body)' }}>进入单人世界，点开房</div>
            <div className="cd-strip-note">首次使用会自动下载联机组件</div>
          </div>
          <div>
            <div className="cd-strip-label">房主</div>
            <div className="cd-strip-value" style={{ fontSize: 'var(--fs-body)' }}>暂停菜单 → 对局域网开放</div>
            <div className="cd-strip-note">邀请码会出现在上面，点复制</div>
          </div>
          <div>
            <div className="cd-strip-label">好友</div>
            <div className="cd-strip-value" style={{ fontSize: 'var(--fs-body)' }}>粘贴邀请码，加入并启动</div>
            <div className="cd-strip-note">双方的游戏版本和模组需要一致</div>
          </div>
        </div>
      </section>
    </div>
  );
}
