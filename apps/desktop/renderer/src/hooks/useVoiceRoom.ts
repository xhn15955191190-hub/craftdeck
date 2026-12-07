import { useCallback, useEffect, useRef, useState } from 'react';
import type { LauncherSettings } from '../../../../../src/launcher/launcherSchemas.js';
import { generateShortVoiceRoomCode } from '../../../../../src/launcher/mqttLite.js';
import type { CraftDeckApi } from '../api/launcherApi.js';
import { VoiceRoomClient, type VoiceRoomSnapshot, type VoiceTalkMode } from '../voice/voiceRoomClient.js';

const INITIAL_SNAPSHOT: VoiceRoomSnapshot = {
  status: 'idle',
  roomCode: '',
  relayMode: 'default-p2p',
  muted: false,
  deafened: false,
  speaking: false,
  talkMode: 'vad',
  pttPressed: false,
  chimeEnabled: true,
  micLevel: 0,
  vadThreshold: 8,
  micLoopback: false,
  peers: []
};

export function useVoiceRoom({
  api,
  settings,
  displayName,
  meterActive,
  onNotify
}: {
  api: CraftDeckApi;
  settings: LauncherSettings | null;
  displayName: string;
  meterActive: boolean;
  onNotify: (msg: string) => void;
}) {
  const clientRef = useRef<VoiceRoomClient | null>(null);
  const [snapshot, setSnapshot] = useState<VoiceRoomSnapshot>(INITIAL_SNAPSHOT);
  const [hotkeyEnabled, setHotkeyEnabled] = useState(true);
  const [overlayEnabled, setOverlayEnabled] = useState(false);
  const [inputDeviceId, setInputDeviceId] = useState('');
  const [outputDeviceId, setOutputDeviceId] = useState('');
  const lastOverlaySigRef = useRef<string>('');

  if (!clientRef.current) {
    clientRef.current = new VoiceRoomClient((next) => setSnapshot(next));
  }

  useEffect(() => {
    clientRef.current?.setEmitMicLevel(meterActive);
  }, [meterActive]);

  const toggleMute = useCallback(() => {
    const client = clientRef.current;
    if (!client) return;
    const next = !client.getSnapshot().muted;
    client.setMuted(next);
  }, []);

  const toggleDeafen = useCallback(() => {
    const client = clientRef.current;
    if (!client) return;
    client.setDeafened(!client.getSnapshot().deafened);
  }, []);

  const joinRoom = useCallback(async (roomCode: string, devices?: { inputDeviceId?: string; outputDeviceId?: string }) => {
    const clean = roomCode.trim().toUpperCase() || generateShortVoiceRoomCode();
    const chosenIn = devices?.inputDeviceId ?? inputDeviceId;
    const chosenOut = devices?.outputDeviceId ?? outputDeviceId;
    const buildDefaultRelay =
      ((import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env?.VITE_DEFAULT_VOICE_SIGNALING_URL ?? '').trim();
    const effectiveSignalingUrl = settings?.voiceSignalingUrl?.trim() || buildDefaultRelay;
    let extraIceServers: RTCIceServer[] = [];
    if (effectiveSignalingUrl && api.voice?.fetchRelayIce) {
      const res = await api.voice.fetchRelayIce({ signalingUrl: effectiveSignalingUrl }).catch(() => ({ iceServers: [] }));
      extraIceServers = res.iceServers ?? [];
    }
    try {
      await clientRef.current!.join({
        roomCode: clean,
        displayName,
        inputDeviceId: chosenIn || undefined,
        outputDeviceId: chosenOut || undefined,
        signalingUrl: effectiveSignalingUrl || undefined,
        turnUrl: settings?.voiceTurnUrl,
        turnUsername: settings?.voiceTurnUsername,
        turnCredential: settings?.voiceTurnCredential,
        extraIceServers,
        vadThreshold: clientRef.current!.getSnapshot().vadThreshold
      });
      onNotify(`已加入语音房间 ${clean}`);
      return clean;
    } catch (error) {
      onNotify(error instanceof Error ? error.message : '加入语音房间失败');
      return null;
    }
  }, [api, displayName, settings, inputDeviceId, outputDeviceId, onNotify]);

  const leaveRoom = useCallback(async () => {
    await clientRef.current?.leave();
    onNotify('已退出语音房间');
  }, [onNotify]);

  // Register global mute hotkey while connected (report conflict clearly)
  useEffect(() => {
    const active = snapshot.status === 'connected' && hotkeyEnabled;
    const accel = settings?.voiceMuteHotkey || 'CommandOrControl+Shift+M';
    let live = true;
    void api.voice?.setHotkey({ enabled: active, accelerator: accel })
      .then((res) => {
        if (live && active && res && !res.registered) {
          onNotify(`全局闭麦快捷键 ${accel} 注册失败（可能已被其他软件占用）`);
        }
      })
      .catch(() => undefined);
    if (!active) return () => { live = false; };
    const off = api.voice?.onToggleMute(() => {
      toggleMute();
    });
    return () => {
      live = false;
      off?.();
    };
  }, [api, snapshot.status, hotkeyEnabled, settings?.voiceMuteHotkey, toggleMute, onNotify]);

  // Sync optional always-on-top speaker HUD overlay (deduplicated: only sends IPC when speaker list/state actually changes!)
  useEffect(() => {
    const visible = snapshot.status === 'connected' && overlayEnabled;
    const speakers = visible
      ? [
          { name: `${displayName} (我)`, speaking: snapshot.speaking, muted: snapshot.muted },
          ...snapshot.peers.map((p) => ({
            name: p.name,
            speaking: p.speaking,
            muted: p.muted || p.localMuted
          }))
        ]
      : [];
    const sig = JSON.stringify({ visible, speakers });
    if (sig === lastOverlaySigRef.current) return;
    lastOverlaySigRef.current = sig;
    void api.voice?.updateOverlay({ visible, speakers }).catch(() => undefined);
  }, [api, snapshot.status, snapshot.speaking, snapshot.muted, snapshot.peers, overlayEnabled, displayName]);

  // Window-scoped Push-to-Talk key hold listener (Hold 'V' when not typing in an input)
  useEffect(() => {
    if (snapshot.status !== 'connected' || snapshot.talkMode !== 'ptt') return;
    const isTypingTarget = (target: EventTarget | null) => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || e.ctrlKey || e.metaKey || e.altKey || isTypingTarget(e.target)) return;
      if (e.code === 'KeyV') {
        clientRef.current?.setPttPressed(true);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'KeyV') {
        clientRef.current?.setPttPressed(false);
      }
    };
    const onBlur = () => clientRef.current?.setPttPressed(false);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      clientRef.current?.setPttPressed(false);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [snapshot.status, snapshot.talkMode]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      void clientRef.current?.leave();
      void api.voice?.setHotkey({ enabled: false }).catch(() => undefined);
      void api.voice?.updateOverlay({ visible: false, speakers: [] }).catch(() => undefined);
    };
  }, [api]);

  return {
    snapshot,
    hotkeyEnabled,
    setHotkeyEnabled,
    overlayEnabled,
    setOverlayEnabled,
    inputDeviceId,
    setInputDeviceId,
    outputDeviceId,
    setOutputDeviceId,
    joinRoom,
    leaveRoom,
    toggleMute,
    toggleDeafen,
    setVadThreshold: (v: number) => clientRef.current?.setVadThreshold(v),
    setTalkMode: (m: VoiceTalkMode) => clientRef.current?.setTalkMode(m),
    setPttPressed: (p: boolean) => clientRef.current?.setPttPressed(p),
    setChimeEnabled: (e: boolean) => clientRef.current?.setChimeEnabled(e),
    setMicLoopback: (v: boolean) => clientRef.current?.setMicLoopback(v),
    setPeerVolume: (id: string, vol: number) => clientRef.current?.setPeerVolume(id, vol),
    setPeerLocalMuted: (id: string, muted: boolean) => clientRef.current?.setPeerLocalMuted(id, muted)
  };
}
