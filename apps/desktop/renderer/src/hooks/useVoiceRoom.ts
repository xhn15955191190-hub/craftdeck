import { useCallback, useEffect, useRef, useState } from 'react';
import type { LauncherSettings } from '../../../../../src/launcher/launcherSchemas.js';
import { generateShortVoiceRoomCode } from '../../../../../src/launcher/mqttLite.js';
import type { CraftDeckApi } from '../api/launcherApi.js';
import { VoiceRoomClient, type VoiceRoomSnapshot } from '../voice/voiceRoomClient.js';

const INITIAL_SNAPSHOT: VoiceRoomSnapshot = {
  status: 'idle',
  roomCode: '',
  relayMode: 'default-p2p',
  muted: false,
  deafened: false,
  speaking: false,
  micLevel: 0,
  vadThreshold: 8,
  micLoopback: false,
  peers: []
};

export function useVoiceRoom({
  api,
  settings,
  displayName,
  onNotify
}: {
  api: CraftDeckApi;
  settings: LauncherSettings | null;
  displayName: string;
  onNotify: (msg: string) => void;
}) {
  const clientRef = useRef<VoiceRoomClient | null>(null);
  const [snapshot, setSnapshot] = useState<VoiceRoomSnapshot>(INITIAL_SNAPSHOT);
  const [hotkeyEnabled, setHotkeyEnabled] = useState(true);
  const [overlayEnabled, setOverlayEnabled] = useState(false);

  if (!clientRef.current) {
    clientRef.current = new VoiceRoomClient((next) => setSnapshot(next));
  }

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
    try {
      await clientRef.current!.join({
        roomCode: clean,
        displayName,
        inputDeviceId: devices?.inputDeviceId,
        outputDeviceId: devices?.outputDeviceId,
        signalingUrl: settings?.voiceSignalingUrl,
        turnUrl: settings?.voiceTurnUrl,
        turnUsername: settings?.voiceTurnUsername,
        turnCredential: settings?.voiceTurnCredential,
        vadThreshold: snapshot.vadThreshold
      });
      onNotify(`已加入语音房间 ${clean}`);
      return clean;
    } catch (error) {
      onNotify(error instanceof Error ? error.message : '加入语音房间失败');
      return null;
    }
  }, [displayName, settings, snapshot.vadThreshold, onNotify]);

  const leaveRoom = useCallback(async () => {
    await clientRef.current?.leave();
    onNotify('已退出语音房间');
  }, [onNotify]);

  // Register global mute hotkey while connected
  useEffect(() => {
    const active = snapshot.status === 'connected' && hotkeyEnabled;
    void api.voice?.setHotkey({
      enabled: active,
      accelerator: settings?.voiceMuteHotkey || 'CommandOrControl+Shift+M'
    }).catch(() => undefined);
    if (!active) return;
    const off = api.voice?.onToggleMute(() => {
      toggleMute();
    });
    return () => {
      off?.();
    };
  }, [api, snapshot.status, hotkeyEnabled, settings?.voiceMuteHotkey, toggleMute]);

  // Sync optional always-on-top speaker HUD overlay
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
    void api.voice?.updateOverlay({ visible, speakers }).catch(() => undefined);
  }, [api, snapshot.status, snapshot.speaking, snapshot.muted, snapshot.peers, overlayEnabled, displayName]);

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
    joinRoom,
    leaveRoom,
    toggleMute,
    toggleDeafen,
    setVadThreshold: (v: number) => clientRef.current?.setVadThreshold(v),
    setMicLoopback: (v: boolean) => clientRef.current?.setMicLoopback(v),
    setPeerVolume: (id: string, vol: number) => clientRef.current?.setPeerVolume(id, vol),
    setPeerLocalMuted: (id: string, muted: boolean) => clientRef.current?.setPeerLocalMuted(id, muted)
  };
}
