import React, { useEffect, useState } from 'react';
import {
  Copy,
  Headphones,
  Microphone,
  MicrophoneSlash,
  PhoneDisconnect,
  SlidersHorizontal,
  SpeakerSlash,
  X
} from '@phosphor-icons/react';
import type { LauncherSettings } from '../../../../../src/launcher/launcherSchemas.js';
import { generateShortVoiceRoomCode } from '../../../../../src/launcher/mqttLite.js';
import type { VoiceRoomSnapshot, VoiceTalkMode } from '../voice/voiceRoomClient.js';
import { Badge, Button, Segment, ToggleSwitch } from './UiPrimitives.js';

export function VoiceRoomDrawer({
  open,
  onClose,
  displayName,
  settings,
  suggestedInviteCode,
  snapshot,
  hotkeyEnabled,
  onToggleHotkey,
  overlayEnabled,
  onToggleOverlay,
  inputDeviceId,
  onChangeInputDevice,
  outputDeviceId,
  onChangeOutputDevice,
  onJoin,
  onLeave,
  onToggleMute,
  onToggleDeafen,
  onSetVadThreshold,
  onSetTalkMode,
  onSetPttPressed,
  onSetChimeEnabled,
  onSetMicLoopback,
  onSetPeerVolume,
  onSetPeerLocalMuted,
  onUpdateSettings,
  onNotify
}: {
  open: boolean;
  onClose: () => void;
  displayName: string;
  settings: LauncherSettings;
  suggestedInviteCode?: string;
  snapshot: VoiceRoomSnapshot;
  hotkeyEnabled: boolean;
  onToggleHotkey: (next: boolean) => void;
  overlayEnabled: boolean;
  onToggleOverlay: (next: boolean) => void;
  inputDeviceId: string;
  onChangeInputDevice: (id: string) => void;
  outputDeviceId: string;
  onChangeOutputDevice: (id: string) => void;
  onJoin: (roomCode: string, devices?: { inputDeviceId?: string; outputDeviceId?: string }) => Promise<string | null>;
  onLeave: () => Promise<void>;
  onToggleMute: () => void;
  onToggleDeafen: () => void;
  onSetVadThreshold: (v: number) => void;
  onSetTalkMode: (m: VoiceTalkMode) => void;
  onSetPttPressed: (p: boolean) => void;
  onSetChimeEnabled: (e: boolean) => void;
  onSetMicLoopback: (v: boolean) => void;
  onSetPeerVolume: (peerId: string, volume: number) => void;
  onSetPeerLocalMuted: (peerId: string, muted: boolean) => void;
  onUpdateSettings: (patch: Partial<LauncherSettings>) => Promise<unknown>;
  onNotify: (msg: string) => void;
}) {
  const [roomInput, setRoomInput] = useState(suggestedInviteCode || '');
  const [inputs, setInputs] = useState<MediaDeviceInfo[]>([]);
  const [outputs, setOutputs] = useState<MediaDeviceInfo[]>([]);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [signalingUrl, setSignalingUrl] = useState(settings.voiceSignalingUrl ?? '');
  const [turnUrl, setTurnUrl] = useState(settings.voiceTurnUrl ?? '');
  const [turnUsername, setTurnUsername] = useState(settings.voiceTurnUsername ?? '');
  const [turnCredential, setTurnCredential] = useState(settings.voiceTurnCredential ?? '');

  useEffect(() => {
    if (suggestedInviteCode && snapshot.status === 'idle') {
      setRoomInput((prev) => prev || suggestedInviteCode);
    }
  }, [suggestedInviteCode, snapshot.status]);

  useEffect(() => {
    setSignalingUrl(settings.voiceSignalingUrl ?? '');
    setTurnUrl(settings.voiceTurnUrl ?? '');
    setTurnUsername(settings.voiceTurnUsername ?? '');
    setTurnCredential(settings.voiceTurnCredential ?? '');
  }, [settings.voiceSignalingUrl, settings.voiceTurnUrl, settings.voiceTurnUsername, settings.voiceTurnCredential]);

  useEffect(() => {
    if (!open || !navigator.mediaDevices?.enumerateDevices) return;
    let live = true;
    void navigator.mediaDevices.enumerateDevices().then((devices) => {
      if (!live) return;
      setInputs(devices.filter((d) => d.kind === 'audioinput'));
      setOutputs(devices.filter((d) => d.kind === 'audiooutput'));
    }).catch(() => undefined);
    return () => { live = false; };
  }, [open, snapshot.status]);

  if (!open) return null;

  const connected = snapshot.status === 'connected';
  const connecting = snapshot.status === 'connecting';

  async function handleCreateOrJoin(code?: string) {
    const chosen = (code ?? roomInput).trim().toUpperCase() || generateShortVoiceRoomCode();
    setRoomInput(chosen);
    await onJoin(chosen, {
      ...(inputDeviceId ? { inputDeviceId } : {}),
      ...(outputDeviceId ? { outputDeviceId } : {})
    });
  }

  async function saveAdvancedNetwork() {
    await onUpdateSettings({
      voiceSignalingUrl: signalingUrl.trim(),
      voiceTurnUrl: turnUrl.trim(),
      voiceTurnUsername: turnUsername.trim(),
      voiceTurnCredential: turnCredential.trim()
    });
    onNotify('已保存语音中继与 TURN 配置（重新进房生效）');
  }

  return (
    <div className="cd-drawer-backdrop" role="dialog" aria-modal="true" aria-label="开黑语音频道" onClick={onClose}>
      <aside className="cd-drawer" style={{ width: 420 }} onClick={(e) => e.stopPropagation()}>
        <div className="cd-panel-head" style={{ margin: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Headphones size={18} style={{ color: 'var(--accent)' }} />
            <h2 className="cd-section-title">开黑语音频道</h2>
            <Badge tone={connected ? 'accent' : snapshot.status === 'error' ? 'negative' : 'neutral'}>
              {connected ? `已连麦 · ${snapshot.peers.length + 1} 人` : connecting ? '连接中…' : '未加入'}
            </Badge>
          </div>
          <Button size="sm" variant="ghost" aria-label="关闭语音抽屉" onClick={onClose}>
            <X size={14} />
          </Button>
        </div>

        <p className="cd-subline" style={{ margin: 0 }}>
          基于 WebRTC Opus 加密直连，不限 Minecraft 版本与模组；切页面或游戏闪退语音不断线。
        </p>

        {snapshot.error && (
          <div className="cd-notice cd-notice--warning" role="alert">
            <span>{snapshot.error}</span>
          </div>
        )}

        {!connected ? (
          <section className="cd-panel cd-panel--well" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <label className="cd-field">
              <span>语音房间码（可填任意 6 位码或当前联机邀请码）</span>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  className="cd-input code"
                  placeholder="输入房间码，留空自动生成"
                  value={roomInput}
                  disabled={connecting}
                  onChange={(e) => setRoomInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleCreateOrJoin();
                  }}
                />
                <Button
                  variant="secondary"
                  style={{ height: 38, flex: 'none' }}
                  disabled={connecting}
                  onClick={() => setRoomInput(generateShortVoiceRoomCode())}
                >
                  随机
                </Button>
              </div>
            </label>

            {suggestedInviteCode && (
              <Button size="sm" variant="secondary" disabled={connecting} onClick={() => void handleCreateOrJoin(suggestedInviteCode)}>
                一键加入当前联机房语音
              </Button>
            )}

            <div className="cd-grid-2" style={{ gap: 8 }}>
              <label className="cd-field">
                <span>输入麦克风</span>
                <select className="cd-select" value={inputDeviceId} onChange={(e) => onChangeInputDevice(e.target.value)}>
                  <option value="">系统默认麦克风</option>
                  {inputs.map((d, idx) => (
                    <option key={d.deviceId || idx} value={d.deviceId}>
                      {d.label || `麦克风 ${idx + 1}`}
                    </option>
                  ))}
                </select>
              </label>
              <label className="cd-field">
                <span>输出耳机/扬声器</span>
                <select className="cd-select" value={outputDeviceId} onChange={(e) => onChangeOutputDevice(e.target.value)}>
                  <option value="">系统默认输出</option>
                  {outputs.map((d, idx) => (
                    <option key={d.deviceId || idx} value={d.deviceId}>
                      {d.label || `扬声器 ${idx + 1}`}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <Button variant="accent" disabled={connecting} onClick={() => void handleCreateOrJoin()}>
              {connecting ? '正在建立语音连接…' : roomInput.trim() ? '加入语音频道' : '创建并进入语音房'}
            </Button>
          </section>
        ) : (
          <>
            <section className="cd-panel cd-panel--well" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <div>
                  <div className="muted" style={{ fontSize: 12 }}>当前语音房间码</div>
                  <div className="code" style={{ fontSize: 18, fontWeight: 600, letterSpacing: '0.06em' }}>
                    {snapshot.roomCode}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <Button
                    size="sm"
                    onClick={() => {
                      void navigator.clipboard.writeText(snapshot.roomCode)
                        .then(() => onNotify(`已复制语音房间码 ${snapshot.roomCode}，发给朋友粘贴加入即可`))
                        .catch(() => onNotify('复制失败'));
                    }}
                  >
                    <Copy size={13} /> 复制房间码
                  </Button>
                  <Button size="sm" variant="danger" onClick={() => void onLeave()}>
                    <PhoneDisconnect size={14} /> 退出
                  </Button>
                </div>
              </div>

              <div style={{ display: 'flex', gap: 8 }}>
                <Button size="sm" variant={snapshot.muted ? 'danger' : 'secondary'} style={{ flex: 1 }} onClick={onToggleMute}>
                  {snapshot.muted ? <MicrophoneSlash size={14} /> : <Microphone size={14} />}
                  <span>{snapshot.muted ? '已闭麦（点此开麦）' : '麦克风开启'}</span>
                </Button>
                <Button size="sm" variant={snapshot.deafened ? 'danger' : 'secondary'} style={{ flex: 1 }} onClick={onToggleDeafen}>
                  {snapshot.deafened ? <SpeakerSlash size={14} /> : <Headphones size={14} />}
                  <span>{snapshot.deafened ? '已关闭耳机' : '耳机正常'}</span>
                </Button>
              </div>
            </section>

            <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ fontSize: 12, fontWeight: 600 }} className="muted">
                房间成员（{snapshot.peers.length + 1}）
              </div>
              <div className="cd-rows">
                <div className="cd-row" style={{ minHeight: 44 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                    <span className={`cd-dot ${snapshot.muted ? 'cd-dot--negative' : snapshot.speaking ? 'cd-dot--accent cd-dot--pulse' : ''}`} />
                    <span className="cd-cell-title truncate">{displayName}（我）</span>
                    {snapshot.speaking && !snapshot.muted && <Badge tone="accent">说话中</Badge>}
                  </div>
                  <span className="faint num" style={{ fontSize: 12 }}>
                    {snapshot.muted ? '已静音' : `音量 ${snapshot.micLevel}%`}
                  </span>
                </div>

                {snapshot.peers.length === 0 ? (
                  <p className="cd-empty" style={{ margin: '6px 0 0', fontSize: 12 }}>
                    等待朋友加入… 把房间码发给朋友，对方在 CraftDeck 打开语音房输入同一房间码即可连麦。
                  </p>
                ) : (
                  snapshot.peers.map((peer) => (
                    <div key={peer.id} className="cd-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                          <span className={`cd-dot ${peer.muted || peer.localMuted ? 'cd-dot--negative' : peer.speaking ? 'cd-dot--accent' : ''}`} />
                          <span className="cd-cell-title truncate">{peer.name}</span>
                          {peer.speaking && <Badge tone="accent">说话中</Badge>}
                          {peer.connectionState === 'connected' ? (
                            peer.rttMs !== undefined ? (
                              <Badge tone={peer.rttMs > 180 ? 'warning' : 'neutral'}>
                                {peer.rttMs} ms · {peer.transportType === 'relay' ? 'TURN' : '直连'}
                              </Badge>
                            ) : null
                          ) : (
                            <Badge tone="warning">{peer.connectionState === 'failed' ? 'NAT 未连通' : '连线中'}</Badge>
                          )}
                        </div>
                        <button
                          type="button"
                          className="cd-text-action"
                          style={{ fontSize: 12, color: peer.localMuted ? 'var(--negative)' : 'var(--muted)' }}
                          onClick={() => onSetPeerLocalMuted(peer.id, !peer.localMuted)}
                        >
                          {peer.localMuted ? '取消屏蔽' : '静音 TA'}
                        </button>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span className="faint num" style={{ fontSize: 11, width: 52 }}>音量 {peer.volume}%</span>
                        <input
                          type="range"
                          min={0}
                          max={200}
                          value={peer.volume}
                          style={{ flex: 1 }}
                          aria-label={`调节 ${peer.name} 音量`}
                          onChange={(e) => onSetPeerVolume(peer.id, Number(e.target.value))}
                        />
                      </div>
                    </div>
                  ))
                )}
              </div>
            </section>

            <section className="cd-panel cd-panel--well" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 13, fontWeight: 500 }}>发言模式</span>
                <Segment
                  label="语音发言模式"
                  value={snapshot.talkMode}
                  onChange={onSetTalkMode}
                  items={[
                    { id: 'vad', label: '自由麦 (VAD)' },
                    { id: 'ptt', label: '按键说话 (PTT)' }
                  ]}
                />
              </div>

              {snapshot.talkMode === 'ptt' ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <Button
                    variant={snapshot.pttPressed ? 'accent' : 'secondary'}
                    disabled={snapshot.muted}
                    onPointerDown={() => onSetPttPressed(true)}
                    onPointerUp={() => onSetPttPressed(false)}
                    onPointerLeave={() => onSetPttPressed(false)}
                    onPointerCancel={() => onSetPttPressed(false)}
                  >
                    <Microphone size={15} />
                    <span>{snapshot.pttPressed ? '正在发言…松开闭麦' : '按住说话（或在窗口内长按 V 键）'}</span>
                  </Button>
                  <div className="cd-meter">
                    <div className="cd-meter-fill" style={{ width: `${Math.min(100, snapshot.micLevel)}%` }} />
                  </div>
                </div>
              ) : (
                <label className="cd-field">
                  <span style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span>降噪门限（过滤键盘声：{snapshot.vadThreshold}）</span>
                    <span className="faint num">当前输入 {snapshot.micLevel}</span>
                  </span>
                  <div className="cd-meter">
                    <div className="cd-meter-fill" style={{ width: `${Math.min(100, snapshot.micLevel)}%` }} />
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={40}
                    value={snapshot.vadThreshold}
                    onChange={(e) => onSetVadThreshold(Number(e.target.value))}
                  />
                </label>
              )}

              <div className="cd-switch-row" style={{ alignItems: 'center' }}>
                <span style={{ fontSize: 13 }}>进出房 / 开闭麦轻提示音</span>
                <ToggleSwitch label="语音提示音" checked={snapshot.chimeEnabled} onChange={onSetChimeEnabled} />
              </div>
              <div className="cd-switch-row" style={{ alignItems: 'center' }}>
                <span style={{ fontSize: 13 }}>麦克风监听自测（听到自己声音）</span>
                <ToggleSwitch label="麦克风自测" checked={snapshot.micLoopback} onChange={onSetMicLoopback} />
              </div>
              <div className="cd-switch-row" style={{ alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 13 }}>全局一键闭麦（{settings.voiceMuteHotkey || 'Ctrl+Shift+M'}）</span>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <select
                    className="cd-select"
                    style={{ width: 126, height: 28, fontSize: 12, padding: '0 8px' }}
                    aria-label="选择全局闭麦快捷键"
                    value={settings.voiceMuteHotkey || 'CommandOrControl+Shift+M'}
                    onChange={(e) => void onUpdateSettings({ voiceMuteHotkey: e.target.value }).then(() => onNotify(`全局闭麦键已设为 ${e.target.value}`))}
                  >
                    <option value="CommandOrControl+Shift+M">Ctrl+Shift+M</option>
                    <option value="F9">F9</option>
                    <option value="F10">F10</option>
                    <option value="Alt+M">Alt+M</option>
                  </select>
                  <ToggleSwitch label="全局一键闭麦快捷键" checked={hotkeyEnabled} onChange={onToggleHotkey} />
                </div>
              </div>
              <div className="cd-switch-row" style={{ alignItems: 'center' }}>
                <span style={{ fontSize: 13 }}>游戏内左上角说话人浮窗</span>
                <ToggleSwitch label="游戏内说话人浮窗" checked={overlayEnabled} onChange={onToggleOverlay} />
              </div>
            </section>
          </>
        )}

        <section style={{ paddingTop: 4, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <button
            type="button"
            className="cd-voice-adv-toggle"
            onClick={() => setAdvancedOpen((v) => !v)}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
              <SlidersHorizontal size={13} />
              <span>{advancedOpen ? '收起高级网络设置' : '高级网络设置（自建 Cloudflare 免费信令 / TURN 穿透）'}</span>
            </span>
          </button>
          {advancedOpen && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <p className="cd-cell-sub" style={{ margin: 0 }}>
                默认使用免配置公共信令直连；如遇校园网或对称 NAT 连不上，可按 <span className="code">deploy/voice-relay/README.md</span> 2 分钟免费部署 Cloudflare 信令 + 1 TB/月 TURN 穿透并填入下方。
              </p>
              <label className="cd-field">
                <span>自定义信令 WebSocket 地址（可选）</span>
                <input
                  className="cd-input code"
                  placeholder="留空用内置默认，或填 wss://xxx.workers.dev/room"
                  value={signalingUrl}
                  onChange={(e) => setSignalingUrl(e.target.value)}
                />
              </label>
              <label className="cd-field">
                <span>TURN 中继地址（可选，穿透对称 NAT）</span>
                <input
                  className="cd-input code"
                  placeholder="如 turn:turn.cloudflare.com:3478"
                  value={turnUrl}
                  onChange={(e) => setTurnUrl(e.target.value)}
                />
              </label>
              <div className="cd-grid-2" style={{ gap: 8 }}>
                <input
                  className="cd-input code"
                  placeholder="TURN 用户名"
                  value={turnUsername}
                  onChange={(e) => setTurnUsername(e.target.value)}
                />
                <input
                  className="cd-input code"
                  type="password"
                  placeholder="TURN 密钥"
                  value={turnCredential}
                  onChange={(e) => setTurnCredential(e.target.value)}
                />
              </div>
              <Button size="sm" onClick={() => void saveAdvancedNetwork()}>保存网络配置</Button>
            </div>
          )}
        </section>
      </aside>
    </div>
  );
}
